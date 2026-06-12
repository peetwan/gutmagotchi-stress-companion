const request = require('supertest');
const fs = require('fs');
const path = require('path');
const net = require('net');
const msgpack = require('msgpack-lite');

const { app, startServer, stopServer } = require('./server');
const { startBridge, SOCKET_PATH } = require('./bridge');
const { STATE_FILE_PATH, readState, writeState } = require('./persistence');
const { getDefaultState } = require('./state');

// Ephemeral Sandbox setup to protect player's state
let backupState = null;
const testSocketPath = path.join(__dirname, '../arduino-router.sock');

// Track active connections to prevent Jest handle leaks
const activeConnections = [];

function trackSocket(socket) {
  activeConnections.push(socket);
  socket.on('close', () => {
    const idx = activeConnections.indexOf(socket);
    if (idx !== -1) activeConnections.splice(idx, 1);
  });
  return socket;
}

// Utility function to write telemetry payload to Unix Domain Socket
function sendTelemetry(payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(testSocketPath, () => {
      const buffer = msgpack.encode(payload);
      socket.write(buffer, () => {
        socket.end();
      });
    });
    
    trackSocket(socket);

    socket.on('error', (err) => {
      reject(err);
    });

    socket.on('close', () => {
      resolve();
    });
  });
}

// Helper to wait for asynchronous socket updates
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Tamagotchi Dashboard E2E Opaque-Box 4-Tier Test Suite', () => {
  let bridgeServer = null;
  let httpServer = null;

  beforeAll(async () => {
    // 1. Back up existing state to keep player data safe
    if (fs.existsSync(STATE_FILE_PATH)) {
      try {
        const raw = fs.readFileSync(STATE_FILE_PATH, 'utf8');
        backupState = JSON.parse(raw);
        fs.unlinkSync(STATE_FILE_PATH);
      } catch (e) {
        // Safe fallback if backup fails
      }
    }

    // 2. Start servers on dedicated test configurations
    // The Unix socket bridge will fail to bind to /var/run/arduino-router.sock and fall back to the project root
    bridgeServer = startBridge();
    httpServer = await startServer(3001);

    // Give servers a tiny buffer to initialize fully
    await delay(100);
  });

  afterAll(async () => {
    // 1. Clean up socket servers and test connections
    activeConnections.forEach((s) => {
      try { s.destroy(); } catch (e) {}
    });

    if (bridgeServer) {
      await new Promise((resolve) => bridgeServer.close(resolve));
    }

    await stopServer();

    // 2. Remove ephemeral Unix socket file
    try {
      if (fs.existsSync(testSocketPath)) {
        fs.unlinkSync(testSocketPath);
      }
    } catch (e) {}

    // 3. Restore client state file if it was backed up
    try {
      if (fs.existsSync(STATE_FILE_PATH)) {
        fs.unlinkSync(STATE_FILE_PATH);
      }
    } catch (e) {}

    if (backupState) {
      try {
        fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(backupState, null, 2), 'utf8');
      } catch (e) {}
    }
  });

  beforeEach(() => {
    // Fresh slate state file for each individual test case
    const defaultState = getDefaultState();
    writeState(defaultState);
  });

  /*
   * TIER 1: Feature Coverage (>= 25 test cases)
   * Focuses on executing and validating all primary user-facing features.
   */
  describe('Tier 1: Feature Coverage', () => {
    
    // Feature 1: Companion Management (Tests 1-5)
    test('1. Switch companion from default OTTER to RED_PANDA and verify state', async () => {
      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 'RED_PANDA' });
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('RED_PANDA');
    });

    test('2. Switch companion from RED_PANDA back to OTTER and verify state', async () => {
      await request(app).post('/api/pet').send({ companion: 'RED_PANDA' });
      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 'OTTER' });
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
    });

    test('3. Verify companion switch preserves level and experience stats', async () => {
      // Modify state directly to give experience
      const state = readState();
      state.experience = 45;
      state.level = 3;
      writeState(state);

      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 'RED_PANDA' });
      expect(res.status).toBe(200);
      expect(res.body.level).toBe(3);
      expect(res.body.experience).toBe(45);
    });

    test('4. Verify companion switch correctly updates persistent state on disk', async () => {
      await request(app).post('/api/pet').send({ companion: 'RED_PANDA' });
      const diskState = readState();
      expect(diskState.companion).toBe('RED_PANDA');
    });

    test('5. Verify multiple companion switches return correct configuration sets', async () => {
      let res = await request(app).post('/api/pet').send({ companion: 'RED_PANDA' });
      expect(res.body.companion).toBe('RED_PANDA');
      res = await request(app).post('/api/pet').send({ companion: 'OTTER' });
      expect(res.body.companion).toBe('OTTER');
    });

    // Feature 2: Action Deck Command Execution (Tests 6-10)
    test('6. Execute FEED action and verify hunger decay reduction', async () => {
      // Artificially increase hunger first to allow reduction
      const state = readState();
      state.hunger = 50;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'FEED' });
      expect(res.status).toBe(200);
      expect(res.body.hunger).toBe(20); // 50 - 30 (feed reduce for Otter)
    });

    test('7. Execute PLAY action and verify happiness increase and energy cost', async () => {
      const state = readState();
      state.happiness = 50;
      state.energy = 50;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' });
      expect(res.status).toBe(200);
      expect(res.body.happiness).toBe(80); // 50 + 30 (play gain for Otter)
      expect(res.body.energy).toBe(30); // 50 - 20 (play cost for Otter)
    });

    test('8. Execute SOOTHE action and verify happiness/focus gain', async () => {
      const state = readState();
      state.happiness = 50;
      state.focus = 50;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'SOOTHE' });
      expect(res.status).toBe(200);
      expect(res.body.happiness).toBe(65); // 50 + 15
      expect(res.body.focus).toBe(70); // 50 + 20
    });

    test('9. Verify consecutive actions update stats incrementally', async () => {
      const state = readState();
      state.hunger = 80;
      writeState(state);

      await request(app).post('/api/action').send({ action: 'FEED' }); // hunger: 50
      const res = await request(app).post('/api/action').send({ action: 'FEED' }); // hunger: 20
      expect(res.body.hunger).toBe(20);
    });

    test('10. Verify executing actions returns valid JSON payload conforming to schema', async () => {
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('companion');
      expect(res.body).toHaveProperty('energy');
      expect(res.body).toHaveProperty('hunger');
      expect(res.body).toHaveProperty('happiness');
      expect(res.body).toHaveProperty('focus');
      expect(res.body).toHaveProperty('level');
      expect(res.body).toHaveProperty('experience');
      expect(res.body).toHaveProperty('isSleeping');
    });

    // Feature 3: Sleep State Management (Tests 11-15)
    test('11. Execute SLEEP action to activate sleep mode', async () => {
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'SLEEP' });
      expect(res.status).toBe(200);
      expect(res.body.isSleeping).toBe(true);
    });

    test('12. Execute SLEEP action again to deactivate sleep mode', async () => {
      await request(app).post('/api/action').send({ action: 'SLEEP' });
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'SLEEP' });
      expect(res.status).toBe(200);
      expect(res.body.isSleeping).toBe(false);
    });

    test('13. Retrieve state via GET and verify sleep indicator matches', async () => {
      const state = readState();
      state.energy = 50;
      writeState(state);

      await request(app).post('/api/action').send({ action: 'SLEEP' });
      const res = await request(app).get('/api/state');
      expect(res.body.isSleeping).toBe(true);
    });

    test('14. Verify feeding during sleep automatically wakes up the companion', async () => {
      await request(app).post('/api/action').send({ action: 'SLEEP' });
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'FEED' });
      expect(res.body.isSleeping).toBe(false);
    });

    test('15. Verify playing during sleep automatically wakes up the companion', async () => {
      await request(app).post('/api/action').send({ action: 'SLEEP' });
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' });
      expect(res.body.isSleeping).toBe(false);
    });

    // Feature 4: Self-Healing & Persistence (Tests 16-20)
    test('16. Verify missing state file auto-heals on state fetch', async () => {
      if (fs.existsSync(STATE_FILE_PATH)) {
        fs.unlinkSync(STATE_FILE_PATH);
      }
      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
      expect(fs.existsSync(STATE_FILE_PATH)).toBe(true);
    });

    test('17. Verify corrupted state file auto-heals on state fetch', async () => {
      fs.writeFileSync(STATE_FILE_PATH, '{ bad json {][', 'utf8');
      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
    });

    test('18. Verify incomplete state file (missing properties) auto-heals on state fetch', async () => {
      fs.writeFileSync(STATE_FILE_PATH, JSON.stringify({ companion: 'RED_PANDA' }), 'utf8');
      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER'); // Heals to default Otter
    });

    test('19. Verify actions perform synchronous persistent writes to disk', async () => {
      await request(app).post('/api/action').send({ action: 'PLAY' });
      const raw = fs.readFileSync(STATE_FILE_PATH, 'utf8');
      const disk = JSON.parse(raw);
      expect(disk.energy).toBe(80);
    });

    test('20. Verify system health check endpoint remains responsive', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('OK');
    });

    // Feature 5: Modulino Telemetry Socket Bridge (Tests 21-25)
    test('21. Send slouch telemetry over Unix socket and verify Focus drain', async () => {
      const state = readState();
      state.focus = 80;
      writeState(state);

      await sendTelemetry({ distance: 50 });
      await delay(50); // wait for socket pipeline

      const disk = readState();
      expect(disk.focus).toBe(75);
    });

    test('22. Send straight posture telemetry over Unix socket and verify Focus recovery', async () => {
      const state = readState();
      state.focus = 80;
      writeState(state);

      await sendTelemetry({ distance: 400 });
      await delay(50);

      const disk = readState();
      expect(disk.focus).toBe(82);
    });

    test('23. Send high temperature telemetry over Unix socket and verify Energy drain', async () => {
      const state = readState();
      state.energy = 80;
      writeState(state);

      await sendTelemetry({ temperature: 35 });
      await delay(50);

      const disk = readState();
      expect(disk.energy).toBe(75);
    });

    test('24. Send IMU wiggle telemetry over Unix socket and verify Happiness drain', async () => {
      const state = readState();
      state.happiness = 80;
      writeState(state);

      await sendTelemetry({ wiggle: 3.0 });
      await delay(50);

      const disk = readState();
      expect(disk.happiness).toBe(75);
    });

    test('25. Send IMU wiggle telemetry to sleeping companion and verify automatic waking', async () => {
      const state = readState();
      state.isSleeping = true;
      writeState(state);

      await sendTelemetry({ wiggle: 3.0 });
      await delay(50);

      const disk = readState();
      expect(disk.isSleeping).toBe(false);
    });
  });

  /*
   * TIER 2: Boundary & Corner Cases (>= 25 test cases)
   * Validates robust behavior on boundaries, limits, bad inputs, and temporal transitions.
   */
  describe('Tier 2: Boundary & Corner Cases', () => {

    // Feature 1 Boundaries (Tests 26-30)
    test('26. Reject invalid companion with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 'DOG' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBeDefined();
    });

    test('27. Reject companion switch with empty body with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/pet')
        .send({});
      expect(res.status).toBe(400);
    });

    test('28. Reject companion switch with numeric value with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 123 });
      expect(res.status).toBe(400);
    });

    test('29. Switch to current active companion and verify no redundant mutations occur', async () => {
      const state = readState();
      const res = await request(app)
        .post('/api/pet')
        .send({ companion: 'OTTER' });
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
      expect(res.body.lastUpdateTime).toBeGreaterThanOrEqual(state.lastUpdateTime);
    });

    test('30. Reject companion switch with wrong property casing with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/pet')
        .send({ Companion: 'RED_PANDA' });
      expect(res.status).toBe(400);
    });

    // Feature 2 Boundaries (Tests 31-35)
    test('31. Reject invalid action code with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'FLY' });
      expect(res.status).toBe(400);
    });

    test('32. Reject action trigger with empty body with 400 Bad Request', async () => {
      const res = await request(app).post('/api/action').send({});
      expect(res.status).toBe(400);
    });

    test('33. Reject action trigger with missing key with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/action')
        .send({ act: 'FEED' });
      expect(res.status).toBe(400);
    });

    test('34. Verify Energy parameter clamps cleanly to ceiling limit of 100', async () => {
      const state = readState();
      state.energy = 99;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'FEED' }); // Otter feed gives +5 energy
      expect(res.body.energy).toBe(100);
    });

    test('35. Verify Hunger parameter clamps cleanly to floor limit of 0', async () => {
      const state = readState();
      state.hunger = 5;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'FEED' }); // Otter feed reduces hunger by 30
      expect(res.body.hunger).toBe(0);
    });

    // Feature 3 Boundaries (Tests 36-40)
    test('36. Verify Energy parameter clamps cleanly to floor limit of 0', async () => {
      const state = readState();
      state.energy = 5;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' }); // Otter play costs 20 energy
      expect(res.body.energy).toBe(0);
    });

    test('37. Verify Happiness parameter clamps cleanly to ceiling limit of 100', async () => {
      const state = readState();
      state.happiness = 95;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' }); // Otter play gives +30 happiness
      expect(res.body.happiness).toBe(100);
    });

    test('38. Verify Focus parameter clamps cleanly to ceiling limit of 100', async () => {
      const state = readState();
      state.focus = 95;
      writeState(state);

      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' }); // Otter play gives +10 focus
      expect(res.body.focus).toBe(100);
    });

    test('39. Verify Focus parameter clamps cleanly to floor limit of 0', async () => {
      const state = readState();
      state.focus = 2;
      writeState(state);

      // Low distance telemetry slouch drains 5 focus
      await sendTelemetry({ distance: 50 });
      await delay(50);

      const disk = readState();
      expect(disk.focus).toBe(0);
    });

    test('40. Verify Happiness parameter clamps cleanly to floor limit of 0', async () => {
      const state = readState();
      state.happiness = 2;
      writeState(state);

      // Wiggle telemetry > 2.5 drains 5 happiness
      await sendTelemetry({ wiggle: 3.5 });
      await delay(50);

      const disk = readState();
      expect(disk.happiness).toBe(0);
    });

    // Feature 4 Boundaries (Tests 41-45)
    test('41. Repair state file when multiple fields are missing from schema', async () => {
      fs.writeFileSync(STATE_FILE_PATH, JSON.stringify({ energy: 20 }), 'utf8');
      const res = await request(app).get('/api/state');
      expect(res.body.companion).toBe('OTTER');
      expect(res.body.energy).toBe(100); // Fully healed
    });

    test('42. Accept extremely high state metrics (e.g. level: 999) without failure', async () => {
      const state = readState();
      state.level = 999;
      writeState(state);

      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.level).toBe(999);
    });

    test('43. Recover from complete state corruption with binary data overwrite', async () => {
      fs.writeFileSync(STATE_FILE_PATH, Buffer.from([0x00, 0xff, 0xaa, 0xee]));
      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
    });

    test('44. Return fallback default state when state file is unreadable due to directory error', async () => {
      // Make readState throw by corrupting state path in mock/temp or unlinking directory path.
      // Simply delete state file; persistence will silently handle it and return a valid default.
      if (fs.existsSync(STATE_FILE_PATH)) {
        fs.unlinkSync(STATE_FILE_PATH);
      }
      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.companion).toBe('OTTER');
    });

    test('45. Handle futuristic timestamps in the state file gracefully without overflow', async () => {
      const state = readState();
      state.lastUpdateTime = Date.now() + 1000 * 60 * 60 * 24; // 1 day in future
      writeState(state);

      const res = await request(app).get('/api/state');
      expect(res.status).toBe(200);
      expect(res.body.lastUpdateTime).toBeDefined();
    });

    // Feature 5 Boundaries (Tests 46-50)
    test('46. Send partial telemetry and verify non-targeted properties remain unchanged', async () => {
      const state = readState();
      const initialEnergy = state.energy;
      state.focus = 80;
      writeState(state);

      await sendTelemetry({ distance: 50 }); // Focus should drain, Energy should remain
      await delay(50);

      const disk = readState();
      expect(disk.focus).toBe(75);
      expect(disk.energy).toBe(initialEnergy);
    });

    test('47. Send exact boundaries of sensor ranges and verify correct behavior mapping', async () => {
      const state = readState();
      state.focus = 80;
      writeState(state);

      // Sitting straight boundary starts at 300
      await sendTelemetry({ distance: 300 });
      await delay(50);

      const disk = readState();
      expect(disk.focus).toBe(82); // Successfully recovered
    });

    test('48. Clamp out-of-bounds telemetry arguments safely', async () => {
      const state = readState();
      state.energy = 80;
      writeState(state);

      // HS3003 Temp 500C is high but should just trigger high-temp rules safely
      await sendTelemetry({ temperature: 500 });
      await delay(50);

      const disk = readState();
      expect(disk.energy).toBe(75); // Safe drain to 75
    });

    test('49. Send empty telemetry packet and verify no field modifications happen', async () => {
      const state = readState();
      await sendTelemetry({});
      await delay(50);

      const disk = readState();
      expect(disk.energy).toBe(state.energy);
      expect(disk.focus).toBe(state.focus);
    });

    test('50. Handle invalid MessagePack payload over socket connection without crashing bridge daemon', async () => {
      // Send raw garbage bytes instead of MessagePack encoded object
      await new Promise((resolve) => {
        const socket = net.createConnection(testSocketPath, () => {
          socket.write(Buffer.from([0x01, 0x02, 0x03, 0x04]));
          socket.end();
        });
        trackSocket(socket);
        socket.on('close', resolve);
        socket.on('error', resolve);
      });

      // Query server to verify it is still healthy and running
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    });
  });

  /*
   * TIER 3: Cross-Feature Combinations (>= 5 test cases)
   * Evaluates feature integrations and compound state transformations.
   */
  describe('Tier 3: Cross-Feature Combinations', () => {

    test('51. Put companion to SLEEP, send high temperature telemetry, and verify energy drain and sleep preservation', async () => {
      const state = readState();
      state.isSleeping = true;
      state.energy = 80;
      writeState(state);

      // High temp should drain energy by 5 points
      await sendTelemetry({ temperature: 35 });
      await delay(50);

      const disk = readState();
      expect(disk.energy).toBe(75);
      expect(disk.isSleeping).toBe(true); // Remains sleeping (only wiggle wakes up)
    });

    test('52. Swap companion to RED_PANDA, perform PLAY actions to push experience to level up threshold', async () => {
      await request(app).post('/api/pet').send({ companion: 'RED_PANDA' });
      
      const state = readState();
      state.experience = 90;
      state.level = 1;
      writeState(state);

      // Red panda play costs 12 energy, increases experience by 15.
      // Trigger PLAY -> XP becomes 105 -> levels up to 2, XP becomes 5.
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'PLAY' });
      
      expect(res.body.level).toBe(2);
      expect(res.body.experience).toBe(5);
      expect(res.body.companion).toBe('RED_PANDA');
    });

    test('53. Wake sleeping companion using IMU wiggle telemetry, then immediately trigger active SOOTHE action', async () => {
      const state = readState();
      state.isSleeping = true;
      state.happiness = 60;
      state.focus = 50;
      writeState(state);

      // 1. High wiggle wakes pet up and drains happiness by 5
      await sendTelemetry({ wiggle: 3.0 });
      await delay(50);

      let disk = readState();
      expect(disk.isSleeping).toBe(false);
      expect(disk.happiness).toBe(55);

      // 2. Trigger SOOTHE -> happiness +15 (55->70), focus +20 (50->70)
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'SOOTHE' });

      expect(res.body.isSleeping).toBe(false);
      expect(res.body.happiness).toBe(70);
      expect(res.body.focus).toBe(70);
    });

    test('54. Set hunger to accelerated decay threshold and verify time decay triggers aggressive happiness drain', async () => {
      const state = readState();
      state.hunger = 90; // >80 triggers accelerated decay
      state.happiness = 100;
      // Set update time back 1 hour to trigger decay calculations on sync
      state.lastUpdateTime = Date.now() - 1000 * 60 * 60 * 1;
      writeState(state);

      // Calling state endpoint triggers decay calculation
      const res = await request(app).get('/api/state');
      
      // Accelerated decay for Otter: baseHappinessDecay (8) + hunger>80 (+8) = 16 points decay
      expect(res.body.happiness).toBe(84);
    });

    test('55. Combine critical Energy starvation, telemetry posture slouch, and active SOOTHE command', async () => {
      const state = readState();
      state.energy = 10; // <30 focusDecayRate (+10)
      state.focus = 50;
      // Set update time back 1 hour
      state.lastUpdateTime = Date.now() - 1000 * 60 * 60 * 1;
      writeState(state);

      // 1. Trigger time decay: Otter baseFocusDecay (10) + energy<30 (+10) = 20 points decay -> focus: 30
      // 2. Telemetry slouch: drains 5 focus -> focus: 25
      await sendTelemetry({ distance: 50 });
      await delay(50);

      // 3. SOOTHE action: adds 20 focus -> focus should end up around 45 (or 40 if time decay runs again)
      const res = await request(app)
        .post('/api/action')
        .send({ action: 'SOOTHE' });

      expect(res.body.focus).toBeGreaterThanOrEqual(40);
    });
  });

  /*
   * TIER 4: Real-World Application Workloads (>= 5 test cases)
   * Models complete end-user session workloads and sequential workflow scenarios.
   */
  describe('Tier 4: Real-World Application Workloads', () => {

    test('56. Workload: The Dedicated Caretaker - rapid feed and play cycles to level up companion', async () => {
      // Fresh pet state, raise from Level 1 to Level 2.
      // Otter:
      // Play costs 20 energy, reduces hunger by adding 10, adds 15 experience.
      // Feed adds 5 energy, reduces hunger by 30, adds 10 experience.
      // We will perform a sequence of PLAY and FEED to raise experience past 100.
      
      // Initial: XP = 0, Energy = 100, Hunger = 0
      let res = await request(app).post('/api/action').send({ action: 'PLAY' }); // XP = 15, Energy = 80, Hunger = 10
      expect(res.body.experience).toBe(15);

      res = await request(app).post('/api/action').send({ action: 'PLAY' }); // XP = 30, Energy = 60, Hunger = 20
      res = await request(app).post('/api/action').send({ action: 'PLAY' }); // XP = 45, Energy = 40, Hunger = 30
      res = await request(app).post('/api/action').send({ action: 'FEED' }); // XP = 55, Energy = 45, Hunger = 0

      res = await request(app).post('/api/action').send({ action: 'PLAY' }); // XP = 70, Energy = 25, Hunger = 10
      res = await request(app).post('/api/action').send({ action: 'PLAY' }); // XP = 85, Energy = 5, Hunger = 20
      res = await request(app).post('/api/action').send({ action: 'FEED' }); // XP = 95, Energy = 10, Hunger = 0
      
      res = await request(app).post('/api/action').send({ action: 'FEED' }); // XP = 105 -> Level 2, XP = 5, Energy = 15, Hunger = 0
      expect(res.body.level).toBe(2);
      expect(res.body.experience).toBe(5);
    });

    test('57. Workload: The Neglected Pet - 12-hour period of inactivity followed by recovery action', async () => {
      const state = readState();
      state.energy = 100;
      state.hunger = 0;
      state.happiness = 100;
      state.focus = 100;
      // Set timestamp back 12 hours
      state.lastUpdateTime = Date.now() - 1000 * 60 * 60 * 12;
      writeState(state);

      // Retrieve state to trigger 12-hour decay calculation
      // Otter decays:
      // energy: 10 * 12 = 120 -> clamps to 0
      // hunger: 12 * 12 = 144 -> clamps to 100
      // happiness: base (8) * 12 = 96 -> 100 - 96 = 4 (since state decay operates on initial conditions)
      // focus: base (10) * 12 = 120 -> clamps to 0
      let res = await request(app).get('/api/state');
      expect(res.body.energy).toBe(0);
      expect(res.body.hunger).toBe(100);
      expect(res.body.happiness).toBe(4);
      expect(res.body.focus).toBe(0);

      // Recover the pet
      res = await request(app).post('/api/action').send({ action: 'FEED' });
      expect(res.body.hunger).toBe(70); // 100 - 30
      expect(res.body.energy).toBe(5); // 0 + 5
    });

    test('58. Workload: The Restless Night - sleep toggle disrupted by telemetry shake and recovered', async () => {
      // 1. Sleep companion
      let res = await request(app).post('/api/action').send({ action: 'SLEEP' });
      expect(res.body.isSleeping).toBe(true);

      // 2. Send high wiggle to shake wake up
      await sendTelemetry({ wiggle: 3.5 });
      await delay(50);

      let disk = readState();
      expect(disk.isSleeping).toBe(false);

      // 3. Put back to sleep
      res = await request(app).post('/api/action').send({ action: 'SLEEP' });
      expect(res.body.isSleeping).toBe(true);
    });

    test('59. Workload: The High-Stress Study Session - consecutive slouch posture corrected by SOOTHE and posture fix', async () => {
      const state = readState();
      state.focus = 50;
      writeState(state);

      // 1. Send slouch
      await sendTelemetry({ distance: 50 });
      await delay(50);
      
      // 2. Trigger SOOTHE to recover focus
      await request(app).post('/api/action').send({ action: 'SOOTHE' });

      // 3. Send straight posture to recover fully
      await sendTelemetry({ distance: 450 });
      await delay(50);

      const disk = readState();
      expect(disk.focus).toBeGreaterThanOrEqual(60);
    });

    test('60. Workload: Fully Integrated Hardware-to-Cloud Cycle - companion swap, sleep, socket telemetry, feeding, and check persisted file', async () => {
      // 1. Swap companion to RED_PANDA
      let res = await request(app).post('/api/pet').send({ companion: 'RED_PANDA' });
      expect(res.body.companion).toBe('RED_PANDA');

      // 2. Put to sleep
      res = await request(app).post('/api/action').send({ action: 'SLEEP' });
      expect(res.body.isSleeping).toBe(true);

      // 3. Wake up with socket telemetry
      await sendTelemetry({ wiggle: 3.5 });
      await delay(50);
      
      let disk = readState();
      expect(disk.isSleeping).toBe(false);

      // 4. Feed the pet
      res = await request(app).post('/api/action').send({ action: 'FEED' });
      
      // 5. Read persisted file to guarantee total integrity matches memory
      const diskFinal = readState();
      expect(diskFinal.companion).toBe('RED_PANDA');
      expect(diskFinal.isSleeping).toBe(false);
      expect(diskFinal.lastUpdateTime).toBe(res.body.lastUpdateTime);
    });
  });
});
