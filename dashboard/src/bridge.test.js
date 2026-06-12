const { processTelemetry } = require('./bridge');
const persistence = require('./persistence');
const { getDefaultState } = require('./state');

jest.mock('./persistence');

describe('Tamagotchi Modulino Socket Bridge Telemetry Mapping Tests', () => {
  let mockState;

  beforeEach(() => {
    jest.clearAllMocks();
    mockState = {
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
    persistence.readState.mockReturnValue(mockState);
  });

  test('should drain Focus by 5 points if distance is < 100mm (slouch posture)', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      focus: 80
    });

    const updated = processTelemetry({ distance: 85 }, mockState.lastUpdateTime);

    expect(updated.focus).toBe(75);
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      focus: 75
    }));
  });

  test('should clamp Focus to 0 if slouch posture drains it past 0', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      focus: 3
    });

    const updated = processTelemetry({ distance: 50 }, mockState.lastUpdateTime);

    expect(updated.focus).toBe(0);
  });

  test('should recover Focus by 2 points if distance is between 300mm and 550mm (sitting straight)', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      focus: 80
    });

    const updated = processTelemetry({ distance: 400 }, mockState.lastUpdateTime);

    expect(updated.focus).toBe(82);
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      focus: 82
    }));
  });

  test('should clamp Focus to 100 if sitting straight recovers it past 100', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      focus: 99
    });

    const updated = processTelemetry({ distance: 350 }, mockState.lastUpdateTime);

    expect(updated.focus).toBe(100);
  });

  test('should not change Focus if distance is between 100mm and 299mm or above 550mm', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      focus: 80
    });

    const updated1 = processTelemetry({ distance: 150 }, mockState.lastUpdateTime);
    expect(updated1.focus).toBe(80);
    expect(persistence.writeState).not.toHaveBeenCalled();

    const updated2 = processTelemetry({ distance: 600 }, mockState.lastUpdateTime);
    expect(updated2.focus).toBe(80);
    expect(persistence.writeState).not.toHaveBeenCalled();
  });

  test('should drain Energy by 5 points if temperature is > 32C (overheating)', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      energy: 80
    });

    const updated = processTelemetry({ temperature: 34.5 }, mockState.lastUpdateTime);

    expect(updated.energy).toBe(75);
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      energy: 75
    }));
  });

  test('should clamp Energy to 0 if overheating drains it past 0', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      energy: 3
    });

    const updated = processTelemetry({ temperature: 33 }, mockState.lastUpdateTime);

    expect(updated.energy).toBe(0);
  });

  test('should not change Energy if temperature is <= 32C', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      energy: 80
    });

    const updated = processTelemetry({ temperature: 31.8 }, mockState.lastUpdateTime);

    expect(updated.energy).toBe(80);
    expect(persistence.writeState).not.toHaveBeenCalled();
  });

  test('should drain Happiness by 5 points if wiggle magnitude is > 2.5 (IMU wiggles)', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      happiness: 80
    });

    const updated = processTelemetry({ wiggle: 2.8 }, mockState.lastUpdateTime);

    expect(updated.happiness).toBe(75);
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      happiness: 75
    }));
  });

  test('should wake up the pet if wiggle is > 2.5 and pet is sleeping', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      happiness: 80,
      isSleeping: true
    });

    const updated = processTelemetry({ wiggle: 3.1 }, mockState.lastUpdateTime);

    expect(updated.isSleeping).toBe(false);
    expect(updated.happiness).toBe(75);
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      isSleeping: false,
      happiness: 75
    }));
  });

  test('should not change Happiness or wake the pet if wiggle magnitude is <= 2.5', () => {
    persistence.readState.mockReturnValue({
      ...mockState,
      happiness: 80,
      isSleeping: true
    });

    const updated = processTelemetry({ wiggle: 2.2 }, mockState.lastUpdateTime);

    expect(updated.happiness).toBe(80);
    expect(updated.isSleeping).toBe(true);
    expect(persistence.writeState).not.toHaveBeenCalled();
  });

  test('should first apply time decay before processing any telemetry updates', () => {
    // Initial state setup at t = 10 hours
    persistence.readState.mockReturnValue({
      companion: 'OTTER',
      energy: 100,
      hunger: 0,
      happiness: 100,
      focus: 100,
      level: 1,
      experience: 0,
      isSleeping: false,
      lastUpdateTime: 1000 * 60 * 60 * 10
    });

    // We process telemetry 1 hour later (t = 11 hours) with slouch posture (distance: 80)
    // 1. Time decay over 1 hour:
    // - energy -> 100 - 10 = 90
    // - hunger -> 0 + 12 = 12
    // - happiness -> 100 - 8 = 92
    // - focus -> 100 - 10 = 90
    // 2. Posture slouch drains 5 focus:
    // - focus -> 90 - 5 = 85
    const oneHourLater = 1000 * 60 * 60 * 11;
    const updated = processTelemetry({ distance: 80 }, oneHourLater);

    expect(updated.energy).toBe(90);
    expect(updated.hunger).toBe(12);
    expect(updated.happiness).toBe(92);
    expect(updated.focus).toBe(85);
    expect(updated.lastUpdateTime).toBe(oneHourLater);
    
    expect(persistence.writeState).toHaveBeenCalledWith(expect.objectContaining({
      energy: 90,
      hunger: 12,
      happiness: 92,
      focus: 85,
      lastUpdateTime: oneHourLater
    }));
  });
});
