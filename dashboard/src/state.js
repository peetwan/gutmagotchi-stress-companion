const DEFAULT_STATE = {
  companion: 'OTTER',
  energy: 100,
  hunger: 0,
  happiness: 100,
  focus: 100,
  level: 1,
  experience: 0,
  isSleeping: false,
  lastUpdateTime: 0,
  mood: 'content',   // current emotional state (driven by MyoDesk wellness signals)
  wellness: null     // last wellness snapshot from MyoDesk (for the HUD), or null
};

const COMPANION_CONFIGS = {
  OTTER: {
    baseEnergyDecay: 10,
    baseHungerRate: 12,
    baseHappinessDecay: 8,
    baseFocusDecay: 10,
    playHappinessGain: 30,
    playEnergyCost: 20,
    feedHappinessGain: 5,
    feedHungerReduce: 30
  },
  RED_PANDA: {
    baseEnergyDecay: 6,
    baseHungerRate: 15,
    baseHappinessDecay: 10,
    baseFocusDecay: 8,
    playHappinessGain: 20,
    playEnergyCost: 12,
    feedHappinessGain: 15,
    feedHungerReduce: 35
  }
};

const SLEEP_CONFIG = {
  energyRechargeRate: 25,
  hungerRate: 4,
  happinessDecay: 2,
  focusDecay: 5
};

function getDefaultState() {
  return { ...DEFAULT_STATE, lastUpdateTime: Date.now() };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function applyDecay(state, currentTime = Date.now()) {
  const elapsedMs = currentTime - state.lastUpdateTime;
  if (elapsedMs <= 0) {
    return { ...state, lastUpdateTime: currentTime };
  }

  const elapsedHours = elapsedMs / (1000 * 60 * 60);
  const config = COMPANION_CONFIGS[state.companion] || COMPANION_CONFIGS.OTTER;

  let { energy, hunger, happiness, focus, level, experience, isSleeping } = state;

  if (isSleeping) {
    const energyNeeded = 100 - energy;
    const timeToFullEnergyHours = energyNeeded / SLEEP_CONFIG.energyRechargeRate;

    if (elapsedHours >= timeToFullEnergyHours) {
      const sleepHours = timeToFullEnergyHours;
      const awakeHours = elapsedHours - sleepHours;

      energy = 100;
      hunger = clamp(hunger + SLEEP_CONFIG.hungerRate * sleepHours, 0, 100);
      happiness = clamp(happiness - SLEEP_CONFIG.happinessDecay * sleepHours, 0, 100);
      focus = clamp(focus - SLEEP_CONFIG.focusDecay * sleepHours, 0, 100);
      isSleeping = false;

      let happinessDecayRate = config.baseHappinessDecay;
      if (hunger > 80) happinessDecayRate += 8;
      if (energy < 20) happinessDecayRate += 8;

      let focusDecayRate = config.baseFocusDecay;
      if (energy < 30) focusDecayRate += 10;

      energy = clamp(energy - config.baseEnergyDecay * awakeHours, 0, 100);
      hunger = clamp(hunger + config.baseHungerRate * awakeHours, 0, 100);
      happiness = clamp(happiness - happinessDecayRate * awakeHours, 0, 100);
      focus = clamp(focus - focusDecayRate * awakeHours, 0, 100);
    } else {
      energy = clamp(energy + SLEEP_CONFIG.energyRechargeRate * elapsedHours, 0, 100);
      hunger = clamp(hunger + SLEEP_CONFIG.hungerRate * elapsedHours, 0, 100);
      happiness = clamp(happiness - SLEEP_CONFIG.happinessDecay * elapsedHours, 0, 100);
      focus = clamp(focus - SLEEP_CONFIG.focusDecay * elapsedHours, 0, 100);
    }
  } else {
    let happinessDecayRate = config.baseHappinessDecay;
    if (hunger > 80) happinessDecayRate += 8;
    if (energy < 20) happinessDecayRate += 8;

    let focusDecayRate = config.baseFocusDecay;
    if (energy < 30) focusDecayRate += 10;

    energy = clamp(energy - config.baseEnergyDecay * elapsedHours, 0, 100);
    hunger = clamp(hunger + config.baseHungerRate * elapsedHours, 0, 100);
    happiness = clamp(happiness - happinessDecayRate * elapsedHours, 0, 100);
    focus = clamp(focus - focusDecayRate * elapsedHours, 0, 100);
  }

  return {
    companion: state.companion,
    energy: Math.round(energy * 100) / 100,
    hunger: Math.round(hunger * 100) / 100,
    happiness: Math.round(happiness * 100) / 100,
    focus: Math.round(focus * 100) / 100,
    level,
    experience,
    isSleeping,
    lastUpdateTime: currentTime,
    mood: state.mood || 'content',     // carry mood/wellness through decay so /api/state keeps them
    wellness: state.wellness || null
  };
}

function applyAction(state, action, currentTime = Date.now()) {
  let updated = applyDecay(state, currentTime);
  const config = COMPANION_CONFIGS[updated.companion] || COMPANION_CONFIGS.OTTER;

  let { energy, hunger, happiness, focus, level, experience, isSleeping } = updated;

  switch (action) {
    case 'FEED':
      if (isSleeping) {
        isSleeping = false;
      }
      hunger = clamp(hunger - config.feedHungerReduce, 0, 100);
      energy = clamp(energy + 5, 0, 100);
      happiness = clamp(happiness + config.feedHappinessGain, 0, 100);
      experience += 10;
      break;

    case 'PLAY':
      if (isSleeping) {
        isSleeping = false;
      }
      happiness = clamp(happiness + config.playHappinessGain, 0, 100);
      energy = clamp(energy - config.playEnergyCost, 0, 100);
      hunger = clamp(hunger + 10, 0, 100);
      focus = clamp(focus + 10, 0, 100);
      experience += 15;
      break;

    case 'SOOTHE':
      if (isSleeping) {
        isSleeping = false;
      }
      happiness = clamp(happiness + 15, 0, 100);
      focus = clamp(focus + 20, 0, 100);
      energy = clamp(energy - 5, 0, 100);
      experience += 5;
      break;

    case 'SLEEP':
      isSleeping = !state.isSleeping;
      break;

    case 'PET':
      // Tap-to-pet from the dashboard. Lightweight version of SOOTHE — keeps
      // the loop satisfying when you check on Mochi but doesn't let you farm
      // happiness by mashing the screen (rate-limited client-side, +3 each).
      if (isSleeping) {
        isSleeping = false;
      }
      happiness = clamp(happiness + 3, 0, 100);
      experience += 1;
      break;

    default:
      throw new Error(`Invalid action: ${action}`);
  }

  if (experience >= 100) {
    level += Math.floor(experience / 100);
    experience = experience % 100;
  }

  return {
    ...updated,
    energy: Math.round(energy * 100) / 100,
    hunger: Math.round(hunger * 100) / 100,
    happiness: Math.round(happiness * 100) / 100,
    focus: Math.round(focus * 100) / 100,
    level,
    experience,
    isSleeping,
    lastUpdateTime: currentTime
  };
}

// --- MyoDesk wellness mirror -------------------------------------------------
// The pet's emotion mirrors the user's measured stress. MyoDesk sends signals;
// we derive a `mood` and apply gentle, time-scaled stat nudges on top of decay.

// Per-second stat deltas applied while the pet sits in each mood (frequency-
// independent: multiplied by real elapsed seconds, so the cadence of incoming
// wellness posts doesn't change the rate of effect).
//
// Bumped energy gain for content/happy so the user can VISIBLY watch Mochi
// recover when their body is calm — was 0.1/0.15, now 0.2/0.3 (~12-18/min
// vs old 6-9/min). Direct-signal modifiers in applyWellness add another
// linkage layer on top so each individual sensor reading visibly nudges a bar.
const MYODESK_RATES = {
  overwhelmed: { happiness: -0.6, focus: -0.5, energy: 0,     xp: 0   },
  tense:       { happiness: -0.3, focus: -0.25, energy: 0,    xp: 0   },
  eye_tired:   { happiness: 0,    focus: -0.2, energy: -0.5,  xp: 0   },
  slouch:      { happiness: 0,    focus: -0.4, energy: 0,     xp: 0   },
  content:     { happiness: 0.2,  focus: 0.2,  energy: 0.2,   xp: 0.3 }, // calm = recovery + XP
  happy:       { happiness: 0.4,  focus: 0.3,  energy: 0.3,   xp: 0.6 }
};

// Map raw multimodal signals to a single mood (first match wins, most urgent
// first). This is the "fusion" step: we accept that any single channel can
// false-positive, so the mood only escalates when multiple weak votes agree
// — see Androutsou et al. 2023 (Electronics) on multimodal feature-level
// fusion outperforming any single modality in workspace stress detection.
function deriveMood(signals) {
  const s = signals || {};
  const tension = Number(s.tensionScore) || 0;
  const stress = (s.stressLevel !== undefined && s.stressLevel !== null)
    ? Number(s.stressLevel)
    : (tension >= 60 ? 2 : tension >= 30 ? 1 : 0);
  const strain = s.eyeStrain === 'STRAIN' || s.eyeStrain === true;
  const lowBlink = typeof s.blinkRate === 'number' && s.blinkRate > 0 && s.blinkRate < 8;
  const posture = s.postureClose === true;
  const fidget = Number(s.fidgetScore) || 0;
  const highFidget = fidget >= 40;   // was 60 — tuned more sensitive so subtle leg shake registers
  // Breathing weak votes — heavy zone (4) OR fast (>22 bpm) + irregular (>0.6)
  const breathZone  = Number(s.breathZone);
  const breathRate  = Number(s.breathRate);
  const breathIrreg = Number(s.breathIrreg);
  const heavyBreath = breathZone >= 4;
  const fastIrregBreath = (Number.isFinite(breathRate) && breathRate > 22)
                       && (Number.isFinite(breathIrreg) && breathIrreg > 0.6);
  const stressBreath = heavyBreath || fastIrregBreath;
  // Voice weak vote — brain z-score >=2 = ~1 std above personal baseline.
  // Quiet (no speech) yields z near 0, so this only fires when voice is
  // ACTIVE AND elevated vs that user's normal speaking pattern.
  const voiceArousal = Number(s.voiceScore);
  const stressVoice = Number.isFinite(voiceArousal) && voiceArousal >= 2.0;

  if (stress >= 2) return 'overwhelmed';      // high facial tension — most urgent
  if (strain || lowBlink) return 'eye_tired'; // eye-strain / micro-naps
  if (posture) return 'slouch';               // leaning too close to the screen

  // Multimodal weak-vote agreement (PDF section 5: fusion outperforms single
  // channel, ~90% accuracy in office workspace study). 4 weak signals:
  // facial stress band, fidget, breathing, voice.
  //
  // CRITICAL: we GATE escalation to 'tense' behind the brain's own band
  // (stress >= 1). If the brain says Calm (hysteresis-respected), the
  // Tension Insights panel says Calm, and Mochi should match — not jump to
  // 'tense' just because one weak vote is firing (e.g. sensor-noisy breath
  // zone or background voice spike). Mood follows the dashboard's truth.
  const weakVotes = (highFidget    ? 1 : 0)
                  + (stressBreath  ? 1 : 0)
                  + (stressVoice   ? 1 : 0);
  if (stress >= 1) {
    if (weakVotes >= 2)                       return 'tense';   // strong multimodal agreement
    if (weakVotes >= 1 && tension >= 30)      return 'tense';   // 1 vote + corroborating facial
  }
  // Brain Calm → Mochi calm too. Relaxed: tension < 25 (was 15) so 'happy'
  // is actually reachable in normal resting state.
  if (tension < 25 && fidget < 25 && !stressBreath && !stressVoice) return 'happy';
  return 'content';
}

function normalizeStress(signals) {
  const s = signals || {};
  const tension = Math.round(Number(s.tensionScore) || 0);
  const stress = (s.stressLevel !== undefined && s.stressLevel !== null)
    ? Number(s.stressLevel)
    : (tension >= 60 ? 2 : tension >= 30 ? 1 : 0);
  return { tension, stress };
}

function applyWellness(state, signals, currentTime = Date.now()) {
  const prevTime = state.lastUpdateTime || currentTime;
  const updated = applyDecay(state, currentTime);
  const dtSec = Math.max(0, Math.min((currentTime - prevTime) / 1000, 5)); // cap so a long gap can't dump

  const mood = deriveMood(signals);
  const rate = MYODESK_RATES[mood] || {};
  const sig = signals || {};      // local alias; another `s` is reused below

  let { energy, hunger, happiness, focus, level, experience } = updated;

  // Only nudge stats while awake; sleeping already recharges on its own schedule.
  if (!updated.isSleeping) {
    happiness = clamp(happiness + (rate.happiness || 0) * dtSec, 0, 100);
    focus = clamp(focus + (rate.focus || 0) * dtSec, 0, 100);
    energy = clamp(energy + (rate.energy || 0) * dtSec, 0, 100);

    // Sustained High stress = cortisol fatigue → drain energy faster (on top
    // of MYODESK_RATES). Caps the additional drain so a brief spike doesn't
    // wreck Mochi.
    if (sig.stressLevel >= 2) {
      energy = clamp(energy - 0.4 * dtSec, 0, 100);
    }

    // ───────────────────────────────────────────────────────────────────
    // Direct signal-to-need linkage (independent of mood). Each sensor
    // reading visibly nudges a specific bar so the user can SEE the
    // sensor-to-Mochi loop happening in real time, not just the mood chip.
    // ───────────────────────────────────────────────────────────────────

    // Heavy breath (zone 4) → autonomic arousal cost → energy drain
    if (Number(sig.breathZone) >= 4) {
      energy = clamp(energy - 0.25 * dtSec, 0, 100);
    }

    // High fidget (sustained motion, leg-shake or typing burst) → focus drain
    // Mirrors fidgeting / attention research (PDF Sec 2 + Farley 2013).
    if ((Number(sig.fidgetScore) || 0) >= 60) {
      focus = clamp(focus - 0.3 * dtSec, 0, 100);
    }

    // Voice tension (z-score ≥ 2σ above personal baseline) → happiness drain
    // — talking loud/tight is a behavioral stress marker (Cambridge 2025).
    if ((Number(sig.voiceScore) || 0) >= 2.0) {
      happiness = clamp(happiness - 0.2 * dtSec, 0, 100);
    }

    // Posture close (leaning into screen) → eye-strain cost → focus drain
    // — beyond the 'slouch' mood, this fires even when other signals dominate
    if (sig.postureClose === true) {
      focus = clamp(focus - 0.15 * dtSec, 0, 100);
    }

    // SUSTAINED CALM BONUS — when zone is Calm AND tension low AND breath
    // not heavy: Mochi recovers a bit faster than the mood rate alone gives.
    // Makes "stay calm to recharge Mochi" visibly real on the dashboard.
    const tensionNow = Number(sig.tensionScore) || 0;
    const calmZone   = sig.stressLevel === 0;
    const breathOk   = !(Number(sig.breathZone) >= 4);
    if (calmZone && tensionNow < 30 && breathOk) {
      energy    = clamp(energy    + 0.15 * dtSec, 0, 100);
      happiness = clamp(happiness + 0.10 * dtSec, 0, 100);
    }

    // Hunger mirror — Mochi's hunger reflects the user's real empty-stomach
    // window (Stress_Detector exposes hours_since_meal + digest_h on /api/latest).
    // Glide toward `targetHunger` rather than snap, so it feels organic.
    //   0  → 60 : ramps as user approaches the digest cutoff
    //   60 → 100: climbs faster once stomach is "empty"
    if (typeof sig.hoursSinceMeal === 'number' && typeof sig.digestH === 'number' && sig.digestH > 0) {
      const empty = Math.max(0, sig.hoursSinceMeal - sig.digestH);
      const baseRatio = Math.min(1.0, sig.hoursSinceMeal / sig.digestH);
      const targetHunger = clamp(baseRatio * 60 + empty * 12, 0, 100);
      hunger = clamp(hunger + (targetHunger - hunger) * 0.06 * dtSec, 0, 100);
    }

    experience += (rate.xp || 0) * dtSec;
    if (experience >= 100) {
      level += Math.floor(experience / 100);
      experience = experience % 100;
    }
  }

  const { tension, stress } = normalizeStress(signals);
  const s = signals || {};
  const wellness = {
    tensionScore: tension,
    stressLevel: stress,
    eyeStrain: (s.eyeStrain === 'STRAIN' || s.eyeStrain === true) ? 'STRAIN' : 'OK',
    blinkRate: (typeof s.blinkRate === 'number') ? Math.round(s.blinkRate) : null,
    postureClose: s.postureClose === true,
    postureState: s.postureState || null,                                                // 'close' | 'ok' | 'far'
    postureDist: (typeof s.postureDist === 'number') ? s.postureDist : null,             // mm
    fidgetScore: (typeof s.fidgetScore === 'number') ? Math.round(s.fidgetScore) : null,
    fidgetPattern: s.fidgetPattern || null,                                              // 'leg_shake' | 'typing' | etc — backend / Mochi context only
    breathRate: (typeof s.breathRate === 'number') ? s.breathRate : null,                // bpm
    breathIrreg: (typeof s.breathIrreg === 'number') ? s.breathIrreg : null,             // 0..1
    breathZone: (typeof s.breathZone === 'number') ? s.breathZone : null,                // 0..4
    voiceScore: (typeof s.voiceScore === 'number') ? s.voiceScore : null,                // z-score, backend mood input only
    updatedAt: currentTime
  };

  return {
    companion: updated.companion,
    energy: Math.round(energy * 100) / 100,
    hunger: Math.round(hunger * 100) / 100,
    happiness: Math.round(happiness * 100) / 100,
    focus: Math.round(focus * 100) / 100,
    level,
    experience: Math.round(experience * 100) / 100,
    isSleeping: updated.isSleeping,
    lastUpdateTime: currentTime,
    mood,
    wellness
  };
}

function switchCompanion(state, companion, currentTime = Date.now()) {
  if (companion !== 'OTTER' && companion !== 'RED_PANDA') {
    throw new Error(`Invalid companion: ${companion}`);
  }
  const decayed = applyDecay(state, currentTime);
  return {
    ...decayed,
    companion,
    lastUpdateTime: currentTime
  };
}

module.exports = {
  getDefaultState,
  applyDecay,
  applyAction,
  applyWellness,
  deriveMood,
  switchCompanion,
  COMPANION_CONFIGS,
  SLEEP_CONFIG,
  MYODESK_RATES
};
