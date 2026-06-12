const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { app } = require('./server');
const { STATE_FILE_PATH } = require('./persistence');

function cleanupStateFile() {
  if (fs.existsSync(STATE_FILE_PATH)) {
    try {
      fs.unlinkSync(STATE_FILE_PATH);
    } catch (e) {
      // Ignore errors if file is locked or cannot be deleted
    }
  }
}

describe('Tamagotchi Express Daemon Integration Tests', () => {
  beforeEach(() => {
    cleanupStateFile();
  });

  afterAll(() => {
    cleanupStateFile();
  });

  test('GET /health should return 200 OK', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'OK',
      message: 'TamagotDashboard is running.'
    });
  });

  test('GET /api/state should initialize and return the default state', async () => {
    const response = await request(app).get('/api/state');
    expect(response.status).toBe(200);
    expect(response.body.companion).toBe('OTTER');
    expect(response.body.energy).toBe(100);
    expect(response.body.hunger).toBe(0);
    expect(response.body.happiness).toBe(100);
    expect(response.body.level).toBe(1);
    expect(fs.existsSync(STATE_FILE_PATH)).toBe(true);
  });

  test('POST /api/action with a valid action should update stats and return 200', async () => {
    await request(app).get('/api/state'); // Initialize state file

    const response = await request(app)
      .post('/api/action')
      .send({ action: 'PLAY' });

    expect(response.status).toBe(200);
    expect(response.body.companion).toBe('OTTER');
    expect(response.body.happiness).toBe(100);
    expect(response.body.energy).toBe(80);
    expect(response.body.hunger).toBe(10);
    expect(response.body.experience).toBe(15);
  });

  test('POST /api/action with an invalid action should return 400 Bad Request', async () => {
    const response = await request(app)
      .post('/api/action')
      .send({ action: 'FLY' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
  });

  test('POST /api/action with missing action should return 400 Bad Request', async () => {
    const response = await request(app)
      .post('/api/action')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
  });

  test('POST /api/pet with a valid companion should switch companion and return 200', async () => {
    await request(app).get('/api/state'); // Initialize state file

    const response = await request(app)
      .post('/api/pet')
      .send({ companion: 'RED_PANDA' });

    expect(response.status).toBe(200);
    expect(response.body.companion).toBe('RED_PANDA');
  });

  test('POST /api/pet with an invalid companion should return 400 Bad Request', async () => {
    const response = await request(app)
      .post('/api/pet')
      .send({ companion: 'DOG' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
  });

  test('POST /api/pet with missing companion should return 400 Bad Request', async () => {
    const response = await request(app)
      .post('/api/pet')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
  });

  test('GET /api/state should heal a corrupted state file', async () => {
    // Corrupt state file by writing invalid JSON string
    fs.writeFileSync(STATE_FILE_PATH, '{ corrupted: "yes", [invalid json', 'utf8');

    const response = await request(app).get('/api/state');
    expect(response.status).toBe(200);
    expect(response.body.companion).toBe('OTTER');
    expect(response.body.energy).toBe(100);
    expect(response.body.hunger).toBe(0);
    expect(response.body.happiness).toBe(100);

    // Verify it healed on disk too
    const diskContent = fs.readFileSync(STATE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(diskContent);
    expect(parsed.companion).toBe('OTTER');
    expect(parsed.energy).toBe(100);
  });

  test('GET /api/state should heal a state file with missing required properties', async () => {
    // Write state file with missing properties
    const incompleteState = {
      companion: 'OTTER',
      energy: 50
    };
    fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(incompleteState), 'utf8');

    const response = await request(app).get('/api/state');
    expect(response.status).toBe(200);
    // Since it was missing required fields, it should heal and return fresh default values
    expect(response.body.companion).toBe('OTTER');
    expect(response.body.energy).toBe(100);
    expect(response.body.hunger).toBe(0);
    expect(response.body.happiness).toBe(100);
  });

  describe('Static Asset Delivery Tests', () => {
    test('GET / should return the HTML index page', async () => {
      const response = await request(app).get('/');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/html/);
      expect(response.text).toContain('<!DOCTYPE html>');
      expect(response.text).toContain('Wellness Companion');
    });

    test('GET /style.css should return the CSS stylesheet', async () => {
      const response = await request(app).get('/style.css');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/css/);
      expect(response.text).toContain(':root');
      expect(response.text).toContain('.device');
    });

    test('GET /app.js should return the client JS script', async () => {
      const response = await request(app).get('/app.js');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/javascript/);
      expect(response.text).toContain('petState');
      expect(response.text).toContain('updateUIState');
    });

    test('GET /game.js should return the Phaser scene script', async () => {
      const response = await request(app).get('/game.js');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/javascript/);
      expect(response.text).toContain('PandaGame');
    });

    test('GET a cat animation sprite should return the PNG image', async () => {
      const response = await request(app).get('/assets/catiso/Idle.png');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/image\/png/);
      expect(response.body).toBeDefined();
    });
  });

  describe('POST /api/wellness (MyoDesk mirror)', () => {
    test('high tension drives the overwhelmed mood and drains happiness', async () => {
      await request(app).get('/api/state'); // initialise full-stat state
      const response = await request(app)
        .post('/api/wellness')
        .send({ tensionScore: 85, stressLevel: 2, eyeStrain: 'OK', blinkRate: 15, postureClose: false });
      expect(response.status).toBe(200);
      expect(response.body.mood).toBe('overwhelmed');
      expect(response.body.wellness.tensionScore).toBe(85);
      expect(response.body.wellness.stressLevel).toBe(2);
    });

    test('eye strain drives the eye_tired mood', async () => {
      const response = await request(app)
        .post('/api/wellness')
        .send({ tensionScore: 5, eyeStrain: 'STRAIN', blinkRate: 4, postureClose: false });
      expect(response.status).toBe(200);
      expect(response.body.mood).toBe('eye_tired');
    });

    test('screen-too-close drives the slouch mood', async () => {
      const response = await request(app)
        .post('/api/wellness')
        .send({ tensionScore: 5, eyeStrain: 'OK', blinkRate: 15, postureClose: true });
      expect(response.status).toBe(200);
      expect(response.body.mood).toBe('slouch');
    });

    test('a calm, healthy reading is happy and keeps stats high', async () => {
      const response = await request(app)
        .post('/api/wellness')
        .send({ tensionScore: 3, stressLevel: 0, eyeStrain: 'OK', blinkRate: 16, postureClose: false });
      expect(response.status).toBe(200);
      expect(response.body.mood).toBe('happy');
    });

    test('an empty body is rejected with 400', async () => {
      const response = await request(app).post('/api/wellness').send({});
      expect(response.status).toBe(400);
    });
  });
});
