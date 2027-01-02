/** Loaded into the programs that tests start on Windows, see `programs.ts`. */
process.once('message', () => { process.emit('SIGTERM'); });
// Waiting for it does not keep the program alive.
process.channel?.unref();
