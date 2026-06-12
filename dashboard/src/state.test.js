const {
  getDefaultState,
  applyDecay,
  applyAction,
  applyWellness,
  deriveMood,
  switchCompanion
} = require('./state');

describe('Tamagotchi State Machine Unit Tests', () => {
  test('getDefaultState should return initialized default values', () => {
    const state = getDefaultState();
    expect(state.companion).toBe('OTTER');
    expect(state.energy).toBe(100);
    expect(state.hunger).toBe(0);
    expect(state.happiness).toBe(100);
    expect(state.focus).toBe(100);
    expect(state.level).toBe(1);
    expect(state.experience).toBe(0);
    expect(state.isSleeping).toBe(false);
    expect(typeof state.lastUpdateTime).toBe('number');
  });

  test('applyDecay should apply decay correctly based on elapsed hours (OTTER)', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 100,
      hunger: 0,
      happiness: 100,
      focus: 100,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = applyDecay(initialState, oneHourLater);

    expect(updated.energy).toBe(90);
    expect(updated.hunger).toBe(12);
    expect(updated.happiness).toBe(92);
    expect(updated.focus).toBe(90);
    expect(updated.lastUpdateTime).toBe(oneHourLater);
  });

  test('applyDecay should apply decay correctly based on elapsed hours (RED_PANDA)', () => {
    const initialState = {
      companion: 'RED_PANDA',
      energy: 100,
      hunger: 0,
      happiness: 100,
      focus: 100,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = applyDecay(initialState, oneHourLater);

    expect(updated.energy).toBe(94);
    expect(updated.hunger).toBe(15);
    expect(updated.happiness).toBe(90);
    expect(updated.focus).toBe(92);
  });

  test('applyDecay should apply accelerated happiness and focus decay under critical conditions', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 10,
      hunger: 90,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = applyDecay(initialState, oneHourLater);

    expect(updated.happiness).toBe(26); // base (8) + hunger>80 (+8) + energy<20 (+8) = 24 hourly decay
    expect(updated.focus).toBe(30); // base (10) + energy<30 (+10) = 20 hourly decay
  });

  test('applyDecay should handle sleep recharging and auto wake-up', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 10,
      happiness: 80,
      focus: 80,
      level: 1,
      experience: 0,
      isSleeping: true,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    // energyNeeded = 50. timeToFullEnergyHours = 50 / 25 = 2 hours.
    // three hours later means 2 hours sleep, 1 hour awake.
    const threeHoursLater = 1000 * 60 * 60 * 13;
    const updated = applyDecay(initialState, threeHoursLater);

    expect(updated.energy).toBe(90); // 2 hrs sleep -> 100 energy, 1 hr awake -> -10 energy = 90
    expect(updated.hunger).toBe(30); // 2 hrs sleep -> +8 (18), 1 hr awake -> +12 (30)
    expect(updated.happiness).toBe(68); // 2 hrs sleep -> -4 (76), 1 hr awake -> -8 (68)
    expect(updated.focus).toBe(60); // 2 hrs sleep -> -10 (70), 1 hr awake -> -10 (60)
    expect(updated.isSleeping).toBe(false);
  });

  test('applyDecay should handle sleep recharging without waking up if elapsed time is short', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 10,
      happiness: 80,
      focus: 80,
      level: 1,
      experience: 0,
      isSleeping: true,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = applyDecay(initialState, oneHourLater);

    expect(updated.energy).toBe(75);
    expect(updated.hunger).toBe(14);
    expect(updated.happiness).toBe(78);
    expect(updated.focus).toBe(75);
    expect(updated.isSleeping).toBe(true);
  });

  test('applyDecay should handle elapsedMs <= 0', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 10,
      happiness: 80,
      focus: 80,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000000
    };

    const updated = applyDecay(initialState, 1000000);
    expect(updated.energy).toBe(50);
    expect(updated.lastUpdateTime).toBe(1000000);

    const updatedPast = applyDecay(initialState, 999999);
    expect(updatedPast.energy).toBe(50);
    expect(updatedPast.lastUpdateTime).toBe(999999);
  });

  test('applyAction FEED should reduce hunger, increase energy and happiness, and grant XP', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'FEED', initialState.lastUpdateTime);

    expect(updated.hunger).toBe(20);
    expect(updated.energy).toBe(55);
    expect(updated.happiness).toBe(55);
    expect(updated.experience).toBe(10);
  });

  test('applyAction PLAY should increase happiness/focus, decrease energy, increase hunger, and grant XP', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'PLAY', initialState.lastUpdateTime);

    expect(updated.happiness).toBe(80);
    expect(updated.energy).toBe(30);
    expect(updated.hunger).toBe(60);
    expect(updated.focus).toBe(60);
    expect(updated.experience).toBe(15);
  });

  test('applyAction SOOTHE should increase happiness/focus, decrease energy slightly, and grant XP', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'SOOTHE', initialState.lastUpdateTime);

    expect(updated.happiness).toBe(65);
    expect(updated.focus).toBe(70);
    expect(updated.energy).toBe(45);
    expect(updated.experience).toBe(5);
  });

  test('applyAction FEED while sleeping should wake pet up and apply action', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: true,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'FEED', initialState.lastUpdateTime);

    expect(updated.isSleeping).toBe(false);
    expect(updated.hunger).toBe(20);
  });

  test('applyAction should handle leveling up', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 90,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'PLAY', initialState.lastUpdateTime);

    expect(updated.level).toBe(2);
    expect(updated.experience).toBe(5);
  });

  test('applyAction SLEEP should toggle sleep status', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 50,
      hunger: 50,
      happiness: 50,
      focus: 50,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const updated = applyAction(initialState, 'SLEEP', initialState.lastUpdateTime);
    expect(updated.isSleeping).toBe(true);

    const updatedBack = applyAction(updated, 'SLEEP', updated.lastUpdateTime);
    expect(updatedBack.isSleeping).toBe(false);
  });

  test('applyAction with invalid action should throw', () => {
    const initialState = getDefaultState();
    expect(() => {
      applyAction(initialState, 'INVALID_ACTION');
    }).toThrow();
  });

  test('switchCompanion should switch pet companion and update lastUpdateTime with decay applied', () => {
    const initialState = {
      companion: 'OTTER',
      energy: 100,
      hunger: 0,
      happiness: 100,
      focus: 100,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    };

    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = switchCompanion(initialState, 'RED_PANDA', oneHourLater);

    expect(updated.companion).toBe('RED_PANDA');
    expect(updated.energy).toBe(90);
    expect(updated.lastUpdateTime).toBe(oneHourLater);
  });

  test('switchCompanion with invalid companion should throw', () => {
    const initialState = getDefaultState();
    expect(() => {
      switchCompanion(initialState, 'INVALID_COMPANION');
    }).toThrow();
  });
});

describe('MyoDesk Wellness Mirror', () => {
  function baseState(overrides = {}) {
    return {
      companion: 'RED_PANDA',
      energy: 80,
      hunger: 20,
      happiness: 80,
      focus: 80,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10,
      mood: 'content',
      wellness: null,
      ...overrides
    };
  }

  test('deriveMood prioritises overwhelmed when stress is high', () => {
    expect(deriveMood({ stressLevel: 2 })).toBe('overwhelmed');
    expect(deriveMood({ tensionScore: 70 })).toBe('overwhelmed');
  });

  test('deriveMood maps each signal band to the right mood', () => {
    expect(deriveMood({ eyeStrain: 'STRAIN' })).toBe('eye_tired');
    expect(deriveMood({ blinkRate: 4 })).toBe('eye_tired');
    expect(deriveMood({ postureClose: true })).toBe('slouch');
    expect(deriveMood({ tensionScore: 40 })).toBe('tense');
    expect(deriveMood({ tensionScore: 5, blinkRate: 16 })).toBe('happy');
    expect(deriveMood({ tensionScore: 20 })).toBe('content');
  });

  test('deriveMood urgency order: tension outranks posture/strain', () => {
    expect(deriveMood({ stressLevel: 2, postureClose: true, eyeStrain: 'STRAIN' })).toBe('overwhelmed');
    expect(deriveMood({ eyeStrain: 'STRAIN', postureClose: true })).toBe('eye_tired');
  });

  test('applyWellness sets mood + a wellness snapshot on the state', () => {
    const now = baseState().lastUpdateTime; // no elapsed time -> no nudge, just classification
    const updated = applyWellness(baseState(), { tensionScore: 85, stressLevel: 2, eyeStrain: 'OK', blinkRate: 15, postureClose: false }, now);
    expect(updated.mood).toBe('overwhelmed');
    expect(updated.wellness.tensionScore).toBe(85);
    expect(updated.wellness.stressLevel).toBe(2);
    expect(updated.wellness.eyeStrain).toBe('OK');
    expect(updated.wellness.postureClose).toBe(false);
  });

  test('sustained high tension drains happiness over time', () => {
    const start = baseState({ happiness: 80 });
    const tenSecLater = start.lastUpdateTime + 10000;
    const updated = applyWellness(start, { stressLevel: 2 }, tenSecLater);
    expect(updated.happiness).toBeLessThan(80); // overwhelmed nudge applied across 10s
  });

  test('sustained calm recovers stats and grants XP', () => {
    const start = baseState({ happiness: 50, focus: 50, experience: 0 });
    const tenSecLater = start.lastUpdateTime + 10000;
    const updated = applyWellness(start, { tensionScore: 3, blinkRate: 16 }, tenSecLater);
    expect(updated.mood).toBe('happy');
    expect(updated.happiness).toBeGreaterThan(50);
    expect(updated.experience).toBeGreaterThan(0);
  });

  test('applyWellness never nudges stats while sleeping', () => {
    const start = baseState({ isSleeping: true, happiness: 60 });
    const tenSecLater = start.lastUpdateTime + 10000;
    const updated = applyWellness(start, { stressLevel: 2 }, tenSecLater);
    // happiness should follow the sleeping decay path only, not the wellness nudge.
    const decayOnly = applyDecay(start, tenSecLater);
    expect(updated.happiness).toBe(decayOnly.happiness);
  });

  test('mood survives a subsequent applyDecay (so /api/state keeps it)', () => {
    const start = baseState();
    const t1 = start.lastUpdateTime + 1000;
    const stressed = applyWellness(start, { stressLevel: 2 }, t1);
    expect(stressed.mood).toBe('overwhelmed');
    const t2 = t1 + 1000;
    const decayed = applyDecay(stressed, t2);
    expect(decayed.mood).toBe('overwhelmed');
    expect(decayed.wellness).not.toBeNull();
  });
});
