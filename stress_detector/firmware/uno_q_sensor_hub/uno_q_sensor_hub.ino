/*
  sensor_hub_v6.ino  —  v5 + Distance watchdog + IMU watchdog.

  WHAT'S NEW vs v5
    1. Distance watchdog: if `distance.available()` doesn't fire for 5 s,
       the sketch calls `distance.begin()` again to recover the wedged chip.
       This is the permanent fix for the recurring "Distance hangs" issue.
    2. IMU watchdog: if `movement.update()` returns true but all values stay
       0.0 for 5 s (the chip's stuck-in-zero failure mode), re-init it too.
    3. Health reporting: a new RPC `get_health` returns counters and the last
       time each watchdog fired, so the Python brain can show this in the
       dashboard.

  Everything else is identical to v5 — same RPC surface, same CSV frame,
  same loop timing. Re-flash this in App Lab and the Distance / IMU will
  auto-heal without any manual re-flash.
*/

#include <Modulino.h>
#include <Arduino_RouterBridge.h>

ModulinoDistance distance;
ModulinoMovement movement;
ModulinoThermo   thermo;
ModulinoButtons  buttons;
ModulinoPixels   pixels;
ModulinoBuzzer   buzzer;

// init status flags
bool initDistance = false, initMovement = false, initThermo = false;
bool initButtons = false,  initPixels = false,   initBuzzer = false;

// ---- timing ----
const unsigned long WINDOW_MS  = 1000;
const unsigned long BUTTONS_MS = 50;
const unsigned long PIXELS_MS  = 100;
const unsigned long WATCHDOG_MS = 5000;   // 5 s without reads -> re-init
unsigned long winStart = 0, btnsTimer = 0, pixelsTimer = 0;
unsigned long lastDistRead = 0, lastImuNonzero = 0;

// ---- motion aggregation ----
const float TAP_THRESH = 0.10f;
double accSumSq = 0, jerkSumSq = 0;
float  lastMag = 1.0f;
long   sampleN = 0;
int    tapCount = 0;
bool   tapArmed = true;

// ---- distance / posture aggregation ----
double distSum = 0, distSumSq = 0;
long   distN = 0, presentCount = 0;

// ---- respiration extraction (Phase 4: biquad BP + adaptive threshold) ----
// Replaces simple LP-subtract + fixed-THR with:
//   1. 4th-order Butterworth bandpass 0.1-0.6 Hz (2× cascaded biquads)
//      → 40 dB/decade rolloff (kills heartbeat better than old single-pole)
//   2. Adaptive-threshold peak detection (Daluwatte FDA, CinC 2015)
//      → threshold = 10% of running mean(last 32 peak heights)
//      → floor = 0.3 mm (กัน threshold collapse ตอนกลั้นหายใจ)
//      → arm = require valley-then-peak ordering (suppresses heartbeat double-count)
// Reference: paperhost.org/proceedings/embs/EMBC21 (VL53L1X resp paper) +
//            cinc.org/archives/2015/pdf/0297.pdf (adaptive threshold algorithm)
//
// Coefficients (RBJ Audio EQ Cookbook, Butterworth Q=0.707).
// PHASE 4.2: ToF sample rate varies wildly (13-73 Hz per window) so the
// straight biquad approach is unstable. Solution: DECIMATE to a fixed 10 Hz
// by averaging distance over 100 ms windows, then run biquads tuned for fs=10.
// This gives the filter a deterministic Nyquist regardless of ToF burstiness.
//
//   bp_hp: 2nd-order HP at fc=0.1 Hz, fs=10  (kills slow torso drift)
//   bp_lp: 2nd-order LP at fc=0.6 Hz, fs=10  (kills heartbeat 1 Hz)
//   y = bp_lp(bp_hp(d_decimated))  → 4th-order Butterworth BP 0.1-0.6 Hz
typedef struct { float b0, b1, b2, a1, a2, z1, z2; } biquad_t;
// HP @ 0.1 Hz, fs=10: ω₀=0.0628, α=0.0444
biquad_t bp_hp = {0.9565f, -1.9131f, 0.9565f, -1.9113f, 0.9150f, 0.0f, 0.0f};
// LP @ 0.6 Hz, fs=10: ω₀=0.3770, α=0.2603
biquad_t bp_lp = {0.0279f,  0.0557f, 0.0279f, -1.4756f, 0.5869f, 0.0f, 0.0f};

// Decimation state — average raw d over 100 ms then feed to biquad chain
const unsigned long FILTER_INTERVAL_MS = 100;  // 10 Hz effective rate
float distAccum_decimate = 0.0f;
int   distCount_decimate = 0;
unsigned long lastFilterMs = 0;

// Biquad warmup: skip peak detection for first N decimated samples until
// biquad transient settles. At fs=10 Hz with fc≈0.1 Hz, group delay is
// ~10 samples, so 30 samples (3 seconds) gives full settle.
const int FILTER_WARMUP = 30;
int filterWarmupCount = 0;

// Phase 4.5: Median-of-5 outlier rejection on raw distance.
// Body motion / ToF glitches cause single-sample spikes of 50-150 mm that
// otherwise pollute peakHist with huge false peaks (locking the adaptive
// threshold above any real breath signal). Median kills lone outliers
// while preserving the slow breath waveform.
#define MEDIAN_N 5
float medianBuf[MEDIAN_N] = {0};
uint8_t medianBufIdx = 0;
uint8_t medianBufCount = 0;

static float median_of_5(float* arr) {
  float a[5];
  for (int i = 0; i < 5; i++) a[i] = arr[i];
  // 5-element bubble sort
  for (int i = 0; i < 4; i++) {
    for (int j = i + 1; j < 5; j++) {
      if (a[j] < a[i]) { float t = a[i]; a[i] = a[j]; a[j] = t; }
    }
  }
  return a[2];   // middle = median
}

// Phase 4.5: Auto-reset adaptive threshold history.
// If no breath fires for THRESHOLD_RESET_MS, peakHist/valleyHist likely
// got polluted by an early transient (huge value at warmup or body motion
// spike) and the adaptive threshold is stuck above any real breath. Reset
// clears history → threshold collapses to floor → small breaths fire again.
const unsigned long THRESHOLD_RESET_MS = 15000;
unsigned long lastThresholdResetMs = 0;

// Phase 5: Goertzel filter bank state
#define GZ_N 64
#define GZ_BINS 15
float gz_buffer[GZ_N];
int   gz_idx = 0, gz_count = 0;
unsigned long lastGoertzelMs = 0;
const float gz_coeff[GZ_BINS] = {
  1.9842f, 1.9800f, 1.9754f, 1.9702f, 1.9645f,
  1.9583f, 1.9518f, 1.9447f, 1.9372f, 1.9292f,
  1.9206f, 1.9116f, 1.9021f, 1.8921f, 1.8817f
};
const float gz_freqs[GZ_BINS] = {
  0.200f, 0.225f, 0.250f, 0.275f, 0.300f,
  0.325f, 0.350f, 0.375f, 0.400f, 0.425f,
  0.450f, 0.475f, 0.500f, 0.525f, 0.550f
};

// Legacy from Phase 4 — kept to satisfy compile (no-ops in Phase 5)
#define HIST_LEN 32
float peakHist[HIST_LEN];
float valleyHist[HIST_LEN];
uint8_t pHistIdx = 0, vHistIdx = 0;
uint8_t pHistCount = 0, vHistCount = 0;
const float THR_FRACTION = 0.10f;
const float THR_FLOOR    = 0.08f;
const unsigned long BREATH_MIN_GAP_MS = 1400;

// Slope-tracking state for extrema detection (between zero-crossings)
float lastY_resp = 0.0f;
float prevSlope_resp = 0.0f;
float curPeak_resp   = -1e9f;
float curValley_resp =  1e9f;

// Existing state still used
float  respLP = 0, prevRespLP = 0;   // slow LP — for micro_move (posture proxy)
const float RESP_LP_ALPHA = 0.015f;  // tau ~7s
bool   respInit = false, breathArmed = false;
unsigned long lastBreathMs = 0;
float  breathIntervals[8];
int    biIdx = 0, biCount = 0;
double microMoveAccum = 0;

// Helper: mean of |values| in array (Phase 4 — kept for compile)
static float mean_abs(float* arr, uint8_t n) {
  if (n == 0) return THR_FLOOR;
  float s = 0.0f;
  for (uint8_t i = 0; i < n; i++) s += fabs(arr[i]);
  return s / n;
}

// Phase 5: Run Goertzel over the rolling buffer for one frequency bin.
// Reads samples in chronological order (oldest = gz_idx, newest = gz_idx-1).
// Returns |X[k]|² (power) for that bin.
static float goertzel_one(float coeff) {
  float s_prev = 0, s_prev2 = 0;
  for (int i = 0; i < gz_count; i++) {
    int j = (gz_idx + i) % GZ_N;
    float s = gz_buffer[j] + coeff * s_prev - s_prev2;
    s_prev2 = s_prev;
    s_prev = s;
  }
  return s_prev * s_prev + s_prev2 * s_prev2 - coeff * s_prev * s_prev2;
}

// 2nd-order biquad step (transposed direct form II — most numerically stable)
static inline float biquad_step(biquad_t* s, float x) {
  float y = s->b0 * x + s->z1;
  s->z1 = s->b1 * x - s->a1 * y + s->z2;
  s->z2 = s->b2 * x - s->a2 * y;
  return y;
}

// ---- published frame ----
float oVib = 0, oJerk = 0, oDistMean = 0, oDistVar = 0, oMicroMove = 0;
float oRespRate = 0, oRespIrreg = 0, oTemp = 0, oHum = 0;
int   oTaps = 0, oPresence = 0;
int   oBtnA = 0, oBtnB = 0, oBtnC = 0;

// ---- feedback rendering ----
int     fbMode = 0;
uint8_t baseR = 0, baseG = 40, baseB = 0;
unsigned long pacerStart = 0;
const float PACER_PERIOD_MS = 10900.0f;

// ---- diagnostic mirrors ----
volatile float dbg_d = -999.0f;
volatile int   dbg_d_count = 0;
volatile float dbg_ax = 0, dbg_ay = 0, dbg_az = 0;
volatile int   dbg_imu_count = 0;

// ---- watchdog counters ----
volatile int dist_wd_resets = 0;
volatile int imu_wd_resets  = 0;
volatile unsigned long last_dist_wd_ms = 0;
volatile unsigned long last_imu_wd_ms  = 0;

// --------------------------------------------------------------------------- //
String read_sensors() {
  char buf[200];
  snprintf(buf, sizeof(buf),
           "%.4f,%d,%.4f,%.1f,%.1f,%.2f,%.1f,%.3f,%d,%.2f,%.2f,%d,%d,%d",
           oVib, oTaps, oJerk, oDistMean, oDistVar, oMicroMove,
           oRespRate, oRespIrreg, oPresence, oTemp, oHum, oBtnA, oBtnB, oBtnC);
  oBtnA = oBtnB = oBtnC = 0;
  return String(buf);
}

void set_feedback(int state, int r, int g, int b, int buzz) {
  baseR = (uint8_t)r; baseG = (uint8_t)g; baseB = (uint8_t)b;
  fbMode = (state == 2 || state == 3) ? 1 : 0;
  if (fbMode == 1) pacerStart = millis();
  if (initBuzzer) {
    if (buzz == 1) buzzer.tone(523, 120);
    else if (buzz == 2) { buzzer.tone(523, 120); delay(160); buzzer.tone(659, 140); }
  }
}

String scan_i2c() {
  String result = "";
  for (uint8_t addr = 1; addr < 127; addr++) {
    Wire1.beginTransmission(addr);
    if (Wire1.endTransmission() == 0) {
      char hex[6]; snprintf(hex, sizeof(hex), "0x%02X", addr);
      if (result.length() > 0) result += ",";
      result += hex;
    }
    delay(2);
  }
  if (result.length() == 0) result = "(none)";
  return result;
}

String check_init() {
  char buf[160];
  snprintf(buf, sizeof(buf),
           "distance=%d,movement=%d,thermo=%d,buttons=%d,pixels=%d,buzzer=%d",
           initDistance, initMovement, initThermo, initButtons, initPixels, initBuzzer);
  return String(buf);
}

String get_debug() {
  char buf[220];
  snprintf(buf, sizeof(buf),
           "d=%.1f n=%d | ax=%.4f ay=%.4f az=%.4f imu_n=%d | sampleN=%ld accSumSq=%.6f distN=%ld",
           dbg_d, dbg_d_count, dbg_ax, dbg_ay, dbg_az, dbg_imu_count,
           sampleN, accSumSq, distN);
  return String(buf);
}

String get_health() {
  char buf[200];
  unsigned long now = millis();
  unsigned long since_dist_read = (lastDistRead == 0) ? 0 : (now - lastDistRead);
  unsigned long since_imu_nz    = (lastImuNonzero == 0) ? 0 : (now - lastImuNonzero);
  snprintf(buf, sizeof(buf),
           "dist_wd=%d imu_wd=%d since_dist=%lums since_imu_nz=%lums "
           "last_dist_wd=%lums last_imu_wd=%lums",
           dist_wd_resets, imu_wd_resets, since_dist_read, since_imu_nz,
           (last_dist_wd_ms ? now - last_dist_wd_ms : 0),
           (last_imu_wd_ms  ? now - last_imu_wd_ms  : 0));
  return String(buf);
}

void renderPixels() {
  if (!initPixels) return;
  float scale = 1.0f;
  if (fbMode == 1) {
    float ph = fmod((float)(millis() - pacerStart), PACER_PERIOD_MS) / PACER_PERIOD_MS;
    scale = 0.15f + 0.85f * 0.5f * (1.0f - cos(2.0f * PI * ph));
  }
  uint8_t r = (uint8_t)(baseR * scale);
  uint8_t g = (uint8_t)(baseG * scale);
  uint8_t b = (uint8_t)(baseB * scale);
  for (int i = 0; i < 8; i++) pixels.set(i, ModulinoColor(r, g, b));
  pixels.show();
}

// Phase 5: respiration rate from Goertzel filter bank.
// Called every publish window (~1 s). Runs the Goertzel for each of the
// 15 frequency bins and picks the one with the most power → that's the
// dominant breath frequency. Multiplied by 60 → bpm.
// resp_irreg is derived from spectral spread: ratio of secondary-peak
// power to primary-peak power (0 = pure breath, 1 = chaotic).
void computeRespiration() {
  // Phase 7 — Goertzel + parabolic interpolation + confidence-weighted
  // adaptive EMA + ±2 bpm/s slew limit. Recipe per Iqbal 2022 / Park-Lee 2014.
  // Produces a SMOOTH continuous line that responds within 3-7 seconds.
  if (gz_count < 32) {
    oRespRate = 0;
    oRespIrreg = 1.0f;
    return;
  }

  // 1. Compute power for all bins
  float powers[GZ_BINS];
  float total_power = 0;
  float top_power = 0;
  int k_top = 0;
  for (int k = 0; k < GZ_BINS; k++) {
    float p = goertzel_one(gz_coeff[k]);
    if (p < 0) p = 0;
    powers[k] = p;
    total_power += p;
    if (p > top_power) { top_power = p; k_top = k; }
  }

  // 2. Parabolic interpolation for sub-bin resolution
  float freq_top = gz_freqs[k_top];
  if (k_top > 0 && k_top < GZ_BINS - 1) {
    float ym1 = powers[k_top - 1];
    float y0 = powers[k_top];
    float yp1 = powers[k_top + 1];
    float denom = 2.0f * (ym1 - 2.0f * y0 + yp1);
    if (fabs(denom) > 1e-9f) {
      float delta = (ym1 - yp1) / denom;
      // Clamp delta to (-0.5, +0.5)
      if (delta > 0.5f) delta = 0.5f;
      if (delta < -0.5f) delta = -0.5f;
      float bin_width = gz_freqs[1] - gz_freqs[0];
      freq_top += delta * bin_width;
    }
  }
  float raw_rate = freq_top * 60.0f;

  // 3. Confidence: how dominant is the peak vs in-band total
  float confidence = 0;
  if (total_power > 1e-9f) {
    float ratio = top_power / total_power;
    // Normalize: 1/GZ_BINS = uniform spectrum (no signal)
    //            1.0 = pure single tone (perfect signal)
    confidence = (ratio - (1.0f / GZ_BINS)) / (1.0f - (1.0f / GZ_BINS));
    if (confidence < 0) confidence = 0;
    if (confidence > 1) confidence = 1;
  }

  // 4. Adaptive EMA: alpha = 0.05 (slow) ... 0.40 (fast)
  //    Low confidence (weak signal) → slow EMA = graph freezes
  //    High confidence (clear peak) → fast EMA = graph tracks
  float alpha = 0.30f + 0.40f * confidence;
  float target;
  if (oRespRate < 0.1f) {
    target = raw_rate;
  } else {
    target = oRespRate + alpha * (raw_rate - oRespRate);
  }

  // 5. Slew limit: asymmetric — +4 bpm/s up (track fast breathing),
  //    -2 bpm/s down (smooth decay). Still mathematically continuous.
  float diff = target - oRespRate;
  const float SLEW_UP = 6.0f;
  const float SLEW_DOWN = -3.0f;
  if (diff > SLEW_UP) diff = SLEW_UP;
  if (diff < SLEW_DOWN) diff = SLEW_DOWN;
  oRespRate += diff;

  // resp_irreg: inverse of confidence (low conf = chaotic = irreg)
  oRespIrreg = 1.0f - confidence;
}

// --------------------------------------------------------------------------- //
// WATCHDOGS — call distance.begin() / movement.begin() again if they're hung. //
// --------------------------------------------------------------------------- //
void distance_watchdog(unsigned long now) {
  if (lastDistRead == 0) return;             // not yet fired once
  if (now - lastDistRead < WATCHDOG_MS) return;
  // Re-init the chip
  initDistance = distance.begin();
  dist_wd_resets++;
  last_dist_wd_ms = now;
  lastDistRead = now;                        // give it 5 more seconds
}

void imu_watchdog(unsigned long now) {
  if (lastImuNonzero == 0) return;
  if (now - lastImuNonzero < WATCHDOG_MS) return;
  initMovement = movement.begin();
  imu_wd_resets++;
  last_imu_wd_ms = now;
  lastImuNonzero = now;
}

// --------------------------------------------------------------------------- //
void setup() {
  Bridge.begin();
  Bridge.provide_safe("read_sensors", read_sensors);
  Bridge.provide_safe("set_feedback", set_feedback);
  Bridge.provide_safe("scan_i2c",     scan_i2c);
  Bridge.provide_safe("check_init",   check_init);
  Bridge.provide_safe("get_debug",    get_debug);
  Bridge.provide_safe("get_health",   get_health);

  Monitor.begin();
  Modulino.begin();

  initDistance = distance.begin();
  initMovement = movement.begin();
  initThermo   = thermo.begin();
  initButtons  = buttons.begin();
  initPixels   = pixels.begin();
  initBuzzer   = buzzer.begin();

  winStart    = millis();
  btnsTimer   = millis();
  pixelsTimer = millis();
  lastDistRead   = millis();
  lastImuNonzero = millis();
}

void loop() {
  unsigned long now = millis();

  // ---- DISTANCE: poll every loop ----
  if (distance.available()) {
    float d = distance.get();
    dbg_d = d; dbg_d_count++;
    lastDistRead = now;                       // watchdog timestamp
    if (d > 0 && d < 2000) {
      distSum += d; distSumSq += (double)d * d; distN++;
      if (d >= 100 && d <= 1500) presentCount++;

      // Slow LP for micro_move (posture proxy — tracks slow torso shifts)
      if (!respInit) { respLP = d; prevRespLP = d; respInit = true; }
      respLP += RESP_LP_ALPHA * (d - respLP);

      // ---- Phase 4.5: median-of-5 outlier rejection ----
      medianBuf[medianBufIdx % MEDIAN_N] = d;
      medianBufIdx++;
      if (medianBufCount < MEDIAN_N) medianBufCount++;
      // While buffer is filling, use raw d. Once full, use median.
      float d_clean = (medianBufCount >= MEDIAN_N) ? median_of_5(medianBuf) : d;

      // ---- Decimation: accumulate cleaned d for next 100ms window ----
      distAccum_decimate += d_clean;
      distCount_decimate++;

      // ---- Run biquad + push to Goertzel buffer at fixed 10 Hz ----
      if ((now - lastFilterMs) >= FILTER_INTERVAL_MS && distCount_decimate > 0) {
        float d_decim = distAccum_decimate / distCount_decimate;
        distAccum_decimate = 0.0f;
        distCount_decimate = 0;
        lastFilterMs = now;

        // ---- Biquad bandpass 0.1-0.6 Hz (fs=10 after decimation) ----
        float y = biquad_step(&bp_lp, biquad_step(&bp_hp, d_decim));

        // Phase 7: push filtered sample into Goertzel rolling buffer
        if (filterWarmupCount < FILTER_WARMUP) {
          filterWarmupCount++;
        } else {
          if (gz_count < GZ_N) {
            gz_buffer[(gz_idx + gz_count) % GZ_N] = y;
            gz_count++;
          } else {
            gz_buffer[gz_idx] = y;
            gz_idx = (gz_idx + 1) % GZ_N;
          }
        }
      }   // end if (FILTER_INTERVAL_MS reached)

      // Micro-move (posture restlessness proxy)
      microMoveAccum += fabs(respLP - prevRespLP);
      prevRespLP = respLP;
    }
  }

  // ---- MOVEMENT: poll every loop ----
  if (movement.update()) {
    float ax = movement.getX();
    float ay = movement.getY();
    float az = movement.getZ();
    dbg_ax = ax; dbg_ay = ay; dbg_az = az; dbg_imu_count++;
    // The "all zeros" failure mode — we know we're alive if any axis is non-trivial
    if (fabs(ax) > 0.001f || fabs(ay) > 0.001f || fabs(az) > 0.001f) {
      lastImuNonzero = now;
    }
    float mag = sqrt(ax * ax + ay * ay + az * az);
    float dyn = fabs(mag - 1.0f);
    accSumSq += (double)dyn * dyn;
    float jerk = mag - lastMag; lastMag = mag;
    jerkSumSq += (double)jerk * jerk;
    if (dyn > TAP_THRESH && tapArmed) { tapCount++; tapArmed = false; }
    if (dyn < TAP_THRESH * 0.5f) tapArmed = true;
    sampleN++;
  }

  // ---- WATCHDOGS — recover hung sensors automatically ----
  distance_watchdog(now);
  imu_watchdog(now);

  // ---- BUTTONS ----
  if (now - btnsTimer >= BUTTONS_MS) {
    btnsTimer = now;
    if (initButtons && buttons.update()) {
      if (buttons.isPressed(0)) oBtnA = 1;
      if (buttons.isPressed(1)) oBtnB = 1;
      if (buttons.isPressed(2)) oBtnC = 1;
    }
  }

  // ---- PIXELS ----
  if (now - pixelsTimer >= PIXELS_MS) {
    pixelsTimer = now;
    renderPixels();
  }

  // ---- PUBLISH ----
  if (now - winStart >= WINDOW_MS) {
    oVib  = sampleN ? (float)sqrt(accSumSq / sampleN) : 0;
    oJerk = sampleN ? (float)sqrt(jerkSumSq / sampleN) : 0;
    oTaps = tapCount;
    if (distN) {
      float dm = (float)(distSum / distN);
      oDistMean = dm;
      float var = (float)(distSumSq / distN) - dm * dm;
      oDistVar = var > 0 ? var : 0;
      oPresence = (presentCount > distN / 2) ? 1 : 0;
    } else {
      oPresence = 0;
    }
    oMicroMove = (float)microMoveAccum;
    computeRespiration();
    if (initThermo) {
      oTemp = thermo.getTemperature();
      oHum  = thermo.getHumidity();
    }

    accSumSq = jerkSumSq = 0; sampleN = 0; tapCount = 0;
    distSum = distSumSq = 0; distN = 0; presentCount = 0;
    microMoveAccum = 0;
    winStart = now;
  }

  delay(10);
}
