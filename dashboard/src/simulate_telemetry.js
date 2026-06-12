const net = require('net');
const fs = require('fs');
const path = require('path');
const msgpack = require('msgpack-lite');

// Try primary socket path first, fall back to project local socket if primary doesn't exist
const PRIMARY_SOCKET = '/var/run/arduino-router.sock';
const FALLBACK_SOCKET = path.join(__dirname, '../arduino-router.sock');

const socketPath = fs.existsSync(PRIMARY_SOCKET) ? PRIMARY_SOCKET : (fs.existsSync(FALLBACK_SOCKET) ? FALLBACK_SOCKET : FALLBACK_SOCKET);

console.log(`[Simulator] Attempting to connect to Unix socket at: ${socketPath}`);

const client = net.createConnection({ path: socketPath }, () => {
  console.log('[Simulator] Connected to Unix socket bridge server.');

  // Generate telemetry payloads
  const payloads = [
    {
      type: 'Normal straight posture',
      data: { distance: 420.0, temperature: 24.5, wiggle: 0.2 }
    },
    {
      type: 'Posture slouch detected (< 100mm)',
      data: { distance: 85.0, temperature: 24.5, wiggle: 0.1 }
    },
    {
      type: 'Overheating detected (> 32C)',
      data: { distance: 400.0, temperature: 35.8, wiggle: 0.3 }
    },
    {
      type: 'High IMU wiggle / shake detected (> 2.5)',
      data: { distance: 410.0, temperature: 24.5, wiggle: 3.2 }
    }
  ];

  let index = 0;
  
  // Periodically send simulated data
  const interval = setInterval(() => {
    if (index >= payloads.length) {
      console.log('[Simulator] All simulated events completed. Closing connection.');
      clearInterval(interval);
      client.end();
      return;
    }

    const payload = payloads[index];
    console.log(`[Simulator] Sending event: ${payload.type}`);
    console.log('[Simulator] Telemetry payload:', payload.data);

    try {
      const buffer = msgpack.encode(payload.data);
      client.write(buffer);
    } catch (err) {
      console.error('[Simulator] Error encoding or writing MessagePack:', err.message);
    }

    index++;
  }, 1500);
});

client.on('error', (err) => {
  console.error(`[Simulator] Connection failed: ${err.message}`);
  console.error(`[Simulator] Please make sure the bridge server is running and listening on: ${socketPath}`);
});

client.on('close', () => {
  console.log('[Simulator] Connection closed.');
});
