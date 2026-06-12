const net = require('net');
const fs = require('fs');
const path = require('path');
const msgpack = require('msgpack-lite');
const { readState, writeState } = require('./persistence');
const { applyDecay } = require('./state');

const SOCKET_PATH = '/var/run/arduino-router.sock';

function processTelemetry(data, currentTime = Date.now()) {
  const { distance, temperature, wiggle } = data;
  
  // Read state and apply elapsed time decay first to stay in sync
  let state = readState();
  state = applyDecay(state, currentTime);

  let mutated = false;

  // 1. Posture slouch (low distance VL53L4CD < 100mm drains Focus)
  if (typeof distance === 'number') {
    if (distance < 100) {
      // Slouch posture drains Focus by 5 points
      state.focus = Math.max(0, state.focus - 5);
      mutated = true;
    } else if (distance >= 300 && distance <= 550) {
      // Sitting straight recovers Focus by 2 points
      state.focus = Math.min(100, state.focus + 2);
      mutated = true;
    }
  }

  // 2. Overheating (high temperature HS3003 > 32C drains Energy)
  if (typeof temperature === 'number') {
    if (temperature > 32) {
      // Overheating drains Energy by 5 points
      state.energy = Math.max(0, state.energy - 5);
      mutated = true;
    }
  }

  // 3. IMU wiggles (high wiggle magnitude > 2.5 triggers restlessness, impacts happiness & sleep)
  if (typeof wiggle === 'number') {
    if (wiggle > 2.5) {
      // Shake triggers restlessness - drains Happiness by 5 points
      state.happiness = Math.max(0, state.happiness - 5);
      
      // If pet is sleeping, a strong shake wakes the pet up
      if (state.isSleeping) {
        state.isSleeping = false;
        console.log('[Bridge] Pet was woken up by high IMU wiggles!');
      }
      mutated = true;
    }
  }

  // If state was modified, save it back to disk
  if (mutated) {
    state.focus = Math.round(state.focus * 100) / 100;
    state.energy = Math.round(state.energy * 100) / 100;
    state.happiness = Math.round(state.happiness * 100) / 100;
    state.lastUpdateTime = currentTime;
    writeState(state);
    console.log('[Bridge] Pet state updated via telemetry:', {
      focus: state.focus,
      energy: state.energy,
      happiness: state.happiness,
      isSleeping: state.isSleeping
    });
  }

  return state;
}

function startBridge() {
  const server = net.createServer((socket) => {
    console.log('[Bridge] Telemetry client connected.');

    // MessagePack decoding stream setup
    const decoder = msgpack.createDecodeStream();
    socket.pipe(decoder);

    decoder.on('data', (data) => {
      try {
        if (data && typeof data === 'object') {
          processTelemetry(data);
        } else {
          console.warn('[Bridge] Received invalid or non-object telemetry payload:', data);
        }
      } catch (err) {
        console.error('[Bridge] Error processing telemetry data:', err.message);
      }
    });

    decoder.on('error', (err) => {
      console.error('[Bridge] MessagePack decode stream error:', err.message);
      socket.destroy();
    });

    socket.on('error', (err) => {
      console.error('[Bridge] Socket connection error:', err.message);
    });

    socket.on('close', () => {
      console.log('[Bridge] Telemetry client disconnected.');
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EACCES' || err.code === 'ENOENT') {
      const fallbackPath = path.join(__dirname, '../arduino-router.sock');
      console.warn(`[Bridge] Port access denied or folder missing at ${SOCKET_PATH}. Falling back to local socket: ${fallbackPath}`);
      
      // Clean up old fallback socket if exists
      try {
        if (fs.existsSync(fallbackPath)) {
          fs.unlinkSync(fallbackPath);
        }
      } catch (unlinkErr) {
        console.warn(`[Bridge] Stale fallback socket cleanup failed: ${unlinkErr.message}`);
      }

      server.listen(fallbackPath, () => {
        console.log(`[Bridge] Unix socket bridge listening on fallback: ${fallbackPath}`);
      });
    } else {
      console.error('[Bridge] Unix socket bridge server error:', err.message);
    }
  });

  // Clean up old stale socket if it exists
  try {
    if (fs.existsSync(SOCKET_PATH)) {
      fs.unlinkSync(SOCKET_PATH);
    }
  } catch (err) {
    console.warn(`[Bridge] Stale socket cleanup warning at ${SOCKET_PATH}: ${err.message}`);
  }

  // Begin listening
  server.listen(SOCKET_PATH, () => {
    console.log(`[Bridge] Unix socket bridge listening on primary path: ${SOCKET_PATH}`);
  });

  return server;
}

module.exports = {
  startBridge,
  processTelemetry,
  SOCKET_PATH
};
