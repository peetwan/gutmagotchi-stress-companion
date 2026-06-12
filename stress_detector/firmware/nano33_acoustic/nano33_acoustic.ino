/*
  nano33_acoustic.ino  —  Multi-signal contactless stress sensor node
  Boards supported: Arduino Nano 33 BLE Sense Rev1 AND Rev2

  Streams 11 numeric features per second over TWO channels:
    1) USB Serial  (CSV "A,...") — for verification with Serial Monitor
    2) BLE notify  (same CSV)    — so the UNO Q Linux can read wirelessly
                                   without needing USB-host plumbing

  BLE GATT layout:
    Local name             : "StressNano"
    Service UUID           : 19B10000-E8F2-537E-4F6C-D104768A1214
    Features characteristic: 19B10001-E8F2-537E-4F6C-D104768A1214
                             properties: READ + NOTIFY
                             value: ASCII string up to ~120 bytes

  Voice (PDM mic): rms, zcr, voiced_ratio, peak, rms_var, hf_ratio, crest, env_mod
  Motion (IMU):    nano_vib   ← BMI270 on Rev2 / LSM9DS1 on Rev1
  Behavior (APDS): prox_var, light

  Raw audio never leaves the board.

  ────────────────────────────────────────────────────────────────────
  IMU library auto-selection
  ────────────────────────────────────────────────────────────────────
  Older sketches hard-coded "Arduino_BMI270_BMM150.h". On a Rev1 board
  (which carries an LSM9DS1, not a BMI270), `IMU.begin()` silently
  returns false and `nano_vib` stays 0 forever. We now pick the right
  library at compile time based on which one the user has installed
  in Arduino IDE:

    Board has BMI270 (Rev2)  → install "Arduino_BMI270_BMM150"
    Board has LSM9DS1 (Rev1) → install "Arduino_LSM9DS1"

  Install only ONE. If both are present, BMI270 wins (preferred for
  Rev2 hardware). On Rev1 with both installed, you'll need to uninstall
  the BMI270 library so the LSM9DS1 path is picked.

  After flashing, watch USB Serial Monitor — the first line printed is
  "# IMU using <BMI270|LSM9DS1>: <ok|FAIL>". That confirms which path
  was selected and whether init succeeded.
*/

// ────────────────────────────────────────────────────────────────────────
// PICK YOUR BOARD — uncomment ONE line below, comment the other.
// (Default is LSM9DS1 because Rev1 is the more common board.)
// ────────────────────────────────────────────────────────────────────────
#define IMU_USE_LSM9DS1     // ← Nano 33 BLE Sense Rev1 (older, no "Rev2" silkscreen)
// #define IMU_USE_BMI270   // ← Nano 33 BLE Sense Rev2 (has "Rev2" on the silkscreen)
// ────────────────────────────────────────────────────────────────────────

#include <PDM.h>
#ifdef IMU_USE_BMI270
  #include <Arduino_BMI270_BMM150.h>
  #define IMU_LIB_NAME "BMI270"
#else
  #include <Arduino_LSM9DS1.h>
  #define IMU_LIB_NAME "LSM9DS1"
#endif
#include <Arduino_APDS9960.h>
#include <ArduinoBLE.h>

static const int SAMPLE_RATE = 16000;
static const int PDM_GAIN    = 40;
static const int SUBFRAME_MS = 100;
static const int SUBFRAME_LEN = SAMPLE_RATE * SUBFRAME_MS / 1000;   // 1600
static const int SUBFRAMES_PER_WINDOW = 10;                         // 1 s
static const float HF_LP_ALPHA = 0.05f;

short        sampleBuffer[512];
volatile int samplesRead = 0;

// ---- sub-frame accumulators (voice) ----
double sfSumSq = 0;
long   sfCount = 0;
long   sfZeroCross = 0;
short  sfPrev = 0;
int    sfPeak = 0;

// ---- window aggregates (voice) ----
double winSubRms[SUBFRAMES_PER_WINDOW];
int    winSubIdx = 0;
double winZcrSum = 0;
int    winPeak = 0;
double winSumX2 = 0, winSumHp2 = 0;
float  hfLp = 0;

// ---- auxiliary sensors, accumulated across the same 1 s window ----
double imuSumSq = 0; long imuN = 0;
double proxSum = 0, proxSumSq = 0; long proxN = 0;
double lightSum = 0; long lightN = 0;
bool   haveIMU = false, haveAPDS = false;

// ---- BLE ----
BLEService                stressService("19B10000-E8F2-537E-4F6C-D104768A1214");
BLEStringCharacteristic   featuresChar("19B10001-E8F2-537E-4F6C-D104768A1214",
                                       BLERead | BLENotify, 120);

void onPDMdata() {
  int bytesAvailable = PDM.available();
  PDM.read(sampleBuffer, bytesAvailable);
  samplesRead = bytesAvailable / 2;
}

void finalizeWindow() {
  double mean = 0;
  for (int i = 0; i < SUBFRAMES_PER_WINDOW; i++) mean += winSubRms[i];
  mean /= SUBFRAMES_PER_WINDOW;

  double var = 0;
  for (int i = 0; i < SUBFRAMES_PER_WINDOW; i++) {
    double d = winSubRms[i] - mean;
    var += d * d;
  }
  double rmsVar = sqrt(var / SUBFRAMES_PER_WINDOW);
  double zcrAvg = winZcrSum / SUBFRAMES_PER_WINDOW;

  double floor = mean * 0.6 + 5.0;
  int voiced = 0, onsets = 0;
  for (int i = 0; i < SUBFRAMES_PER_WINDOW; i++) {
    if (winSubRms[i] > floor) voiced++;
    if (i > 0 && winSubRms[i] > winSubRms[i - 1] * 1.3 + 1.0) onsets++;
  }
  double voicedRatio = (double)voiced / SUBFRAMES_PER_WINDOW;
  double crest = winPeak / (mean + 1.0);
  double hfRatio = sqrt(winSumHp2 / (winSumX2 + 1.0));

  double nanoVib = imuN ? sqrt(imuSumSq / imuN) : 0.0;
  double proxMean = proxN ? proxSum / proxN : 0.0;
  double proxVar = proxN ? sqrt(fmax(0.0, proxSumSq / proxN - proxMean * proxMean)) : 0.0;
  double light = lightN ? lightSum / lightN : 0.0;

  // single CSV line, sent over BOTH USB serial AND BLE notify
  char buf[120];
  int len = snprintf(buf, sizeof(buf),
    "A,%.2f,%.5f,%.2f,%d,%.2f,%.4f,%.2f,%d,%.4f,%.2f,%.0f",
    mean, zcrAvg, voicedRatio, winPeak, rmsVar,
    hfRatio, crest, onsets, nanoVib, proxVar, light);

  Serial.println(buf);
  if (len > 0) {
    featuresChar.writeValue(buf);          // pushes a BLE notify to subscribers
  }

  // reset window
  winSubIdx = 0; winZcrSum = 0; winPeak = 0; winSumX2 = 0; winSumHp2 = 0;
  imuSumSq = 0; imuN = 0;
  proxSum = 0; proxSumSq = 0; proxN = 0;
  lightSum = 0; lightN = 0;
}

void finalizeSubframe() {
  double rms = sqrt(sfSumSq / sfCount);
  winSubRms[winSubIdx] = rms;
  winZcrSum += (double)sfZeroCross / sfCount;
  if (sfPeak > winPeak) winPeak = sfPeak;
  winSubIdx++;

  sfSumSq = 0; sfCount = 0; sfZeroCross = 0; sfPeak = 0;
  if (winSubIdx >= SUBFRAMES_PER_WINDOW) finalizeWindow();
}

void processSample(short s) {
  sfSumSq += (double)s * (double)s;
  if ((s >= 0) != (sfPrev >= 0)) sfZeroCross++;
  sfPrev = s;
  int a = abs(s);
  if (a > sfPeak) sfPeak = a;

  hfLp += HF_LP_ALPHA * ((float)s - hfLp);
  float hp = (float)s - hfLp;
  winSumX2 += (double)s * (double)s;
  winSumHp2 += (double)hp * hp;

  sfCount++;
  if (sfCount >= SUBFRAME_LEN) finalizeSubframe();
}

void pollAux() {
  if (haveIMU && IMU.accelerationAvailable()) {
    float x, y, z;
    IMU.readAcceleration(x, y, z);
    float dyn = fabs(sqrt(x * x + y * y + z * z) - 1.0f);
    imuSumSq += (double)dyn * dyn;
    imuN++;
  }
  if (haveAPDS) {
    if (APDS.proximityAvailable()) {
      int p = APDS.readProximity();
      proxSum += p; proxSumSq += (double)p * p; proxN++;
    }
    if (APDS.colorAvailable()) {
      int r, g, b;
      APDS.readColor(r, g, b);
      lightSum += (r + g + b); lightN++;
    }
  }
}

void setup() {
  Serial.begin(115200);
  while (!Serial && millis() < 3000) { }

  haveIMU = IMU.begin();
  haveAPDS = APDS.begin();

  // Explicit boot banner so the user can verify in Serial Monitor that the
  // right IMU library was picked and that init actually succeeded. If this
  // says "FAIL", nano_vib will be 0 forever — install the matching library.
  Serial.print("# IMU using ");
  Serial.print(IMU_LIB_NAME);
  Serial.print(": ");
  Serial.println(haveIMU ? "ok" : "FAIL — wrong library for this board rev");
  Serial.print("# APDS9960: ");
  Serial.println(haveAPDS ? "ok" : "skipped");

  PDM.onReceive(onPDMdata);
  PDM.setGain(PDM_GAIN);
  if (!PDM.begin(1, SAMPLE_RATE)) {
    Serial.println("# PDM init failed");
    while (1) { }
  }

  // ---- BLE peripheral ----
  if (!BLE.begin()) {
    Serial.println("# BLE init failed");
    while (1) { }
  }
  BLE.setLocalName("StressNano");
  BLE.setDeviceName("StressNano");
  BLE.setAdvertisedService(stressService);
  stressService.addCharacteristic(featuresChar);
  BLE.addService(stressService);
  featuresChar.writeValue("init");
  BLE.advertise();
  Serial.println("# BLE advertising as 'StressNano'");
}

void loop() {
  BLE.poll();             // keep BLE stack responsive (non-blocking)
  pollAux();
  if (samplesRead) {
    int n = samplesRead;
    samplesRead = 0;
    for (int i = 0; i < n; i++) processSample(sampleBuffer[i]);
  }
}
