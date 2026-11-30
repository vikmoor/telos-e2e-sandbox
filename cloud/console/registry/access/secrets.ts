import { secret } from "telos/secret";

/** Key material for signing browser sessions. Any long random string; `telos console install` generates one. */
export const consoleSessionKey = secret("ConsoleSessionKey");
