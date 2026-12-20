#!/usr/bin/env node
import { main } from '../src/cli.mjs';

main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (err) => {
    process.stderr.write(`precarium: ${err.message}\n`);
    process.exit(err.exitCode ?? 1);
  },
);
