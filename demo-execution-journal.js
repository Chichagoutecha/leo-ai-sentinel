'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

function createDemoJournal(directory) {
  function filename(name) {
    if (!path.isAbsolute(directory || '') || !/^(?:[a-z-]+|plan-[a-f0-9]{64})$/.test(name)) {
      throw Error('DEMO_PERSISTENT_JOURNAL_PATH_REQUIRED');
    }
    return path.join(directory, name + '.json');
  }

  return {
    async read(name) {
      try {
        return JSON.parse(await fs.readFile(filename(name), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async record(name, value) {
      const target = filename(name);
      const temporary = path.join(directory, '.' + randomUUID());
      const file = await fs.open(temporary, 'wx', 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(value) + '\n');
          await file.sync();
        } finally {
          await file.close();
        }
        try {
          // A single atomic winner across processes sharing this filesystem.
          await fs.link(temporary, target);
        } catch (error) {
          if (error.code === 'EEXIST') return false;
          throw error;
        }
        const parent = await fs.open(directory, 'r');
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
        return true;
      } finally {
        await fs.unlink(temporary);
      }
    }
  };
}

module.exports = { createDemoJournal };
