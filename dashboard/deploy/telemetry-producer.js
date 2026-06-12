// Example telemetry producer for the Arduino Uno Q (or any host).
//
// HOW THE BRIDGE WORKS:
//   `src/bridge.js` is the SERVER — it LISTENS on the Unix socket and decodes a
//   MessagePack stream. This script is the CLIENT — it CONNECTS to that socket
//   and STREAMS sensor readings to it.
//
// TELEMETRY CONTRACT (what bridge.js reads — all fields optional, must be numbers):
//   {
//     distance:    <number>  // mm   (VL53L4CD)  <100 drains focus; 300-550 restores it
//     temperature: <number>  // °C   (HS3003)    >32 drains energy
//     wiggle:      <number>  // g    (IMU magnitude) >2.5 drains happiness + wakes the pet
//   }
//
// RUN ORDER:
//   1) npm start                 # starts the server + bridge (the socket listener)
//   2) node deploy/telemetry-producer.js   # this client streams readings in
//
// ON THE UNO Q: replace readSensors() below with real Modulino values coming from
// the STM32 MCU (via the MPU<->MCU bridge / serial). Everything else stays the same.

const net = require('net');
const fs = require('fs');
const path = require('path');
const msgpack = require('msgpack-lite');

// Match bridge.js: it listens on the primary path, or a local fallback if it
// couldn't bind the primary (e.g. no permission to /var/run).
const PRIMARY = '/var/run/arduino-router.sock';
const FALLBACK = path.join(__dirname, '..', 'arduino-router.sock');
const SOCKET_PATH = fs.existsSync(PRIMARY) ? PRIMARY : FALLBACK;

const SEND_INTERVAL_MS = 1000;

// Replace this with real Modulino reads on the Uno Q. The demo returns gentle
// random values so you can watch telemetry affect the pet without hardware.
function readSensors() {
    return {
        distance: 250 + Math.round(Math.random() * 350),   // ~250-600 mm
        temperature: 24 + Math.random() * 6,                // ~24-30 °C
        wiggle: Math.random() * 1.5                         // ~0-1.5 g (calm)
    };
}

function connectAndStream() {
    const client = net.connect(SOCKET_PATH, () => {
        console.log(`[Producer] Connected to bridge at ${SOCKET_PATH}`);
        const timer = setInterval(() => {
            const reading = readSensors();
            client.write(msgpack.encode(reading)); // bridge.js decodes this stream
        }, SEND_INTERVAL_MS);
        client.on('close', () => clearInterval(timer));
    });

    client.on('error', (err) => {
        console.error(`[Producer] Socket error (${err.code}). Is the server running? Retrying in 3s…`);
        setTimeout(connectAndStream, 3000);
    });
    client.on('close', () => {
        console.warn('[Producer] Disconnected. Reconnecting in 3s…');
        setTimeout(connectAndStream, 3000);
    });
}

connectAndStream();
