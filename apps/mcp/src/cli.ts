#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { versionLine } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

new Command('its-hosted')
  .description('Deploy apps to your own server from a coding agent.')
  .version(versionLine(manifest.version))
  .parse();
