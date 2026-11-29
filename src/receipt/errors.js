// Re-export kelas error bersama supaya `app.onError` mengenali instanceof-nya
// (sebelumnya kelas lokal membuat 400/403 berubah menjadi 500).
export { PosError } from "../pos/errors.js";
