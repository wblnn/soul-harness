#!/usr/bin/env node
import { runCli, type CliIo } from './main.js';

const io: CliIo = {
  env: process.env,
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

const code = await runCli(process.argv.slice(2), io);
process.exitCode = code;
