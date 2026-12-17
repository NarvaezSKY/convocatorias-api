// Node 26 removed buffer.SlowBuffer, which buffer-equal-constant-time (a
// dependency of jsonwebtoken) still reads at load time. Restore an alias
// before the app loads so JWT signing/verification keeps working.
const buffer = require("buffer");

if (!buffer.SlowBuffer) {
  buffer.SlowBuffer = buffer.Buffer;
}
