require("dotenv").config();

const config = {
  PORT: Number(process.env.PORT),
  debug: process.env.DEBUG === 'true' ? true : false,
  TELEMETRY_SOCKET: process.env.TELEMETRY_SOCKET_ENDPOINTS
}

export default config;