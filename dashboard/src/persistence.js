const fs = require('fs');
const path = require('path');
const { getDefaultState } = require('./state');

const STATE_FILE_PATH = path.join(__dirname, '../pet_state.json');

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE_PATH)) {
      const defaultState = getDefaultState();
      writeState(defaultState);
      return defaultState;
    }
    const data = fs.readFileSync(STATE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(data);
    
    const requiredFields = [
      'companion',
      'energy',
      'hunger',
      'happiness',
      'focus',
      'level',
      'experience',
      'isSleeping',
      'lastUpdateTime'
    ];
    
    const missingField = requiredFields.some((field) => parsed[field] === undefined);
    if (missingField) {
      const defaultState = getDefaultState();
      writeState(defaultState);
      return defaultState;
    }
    
    return parsed;
  } catch (error) {
    const defaultState = getDefaultState();
    writeState(defaultState);
    return defaultState;
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

module.exports = {
  readState,
  writeState,
  STATE_FILE_PATH
};
