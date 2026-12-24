// PM2 process file for the Hostinger VPS. Secrets are NOT stored here: the API
// reads them from <APP_DIR>/.env (src/config/env.js loads that file).
//
//   cd <APP_DIR> && pm2 start deploy/ecosystem.config.cjs --env production
//
// Run exactly ONE instance in fork mode. The API owns two timers (pending-order
// expiry every 60 s, email queue every 30 s) and its rate limiters are
// in-memory; cluster mode or several processes would multiply both.
module.exports = {
  apps: [
    {
      name: "sgs-api",
      script: "src/server.js", // the long-running entry point, never api/index.js (Vercel)
      cwd: __dirname + "/..",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "30s",
      restart_delay: 2000,
      max_memory_restart: "512M",
      // server.js allows 10 s for a graceful shutdown; PM2 waits longer than that
      // before sending SIGKILL.
      kill_timeout: 15000,
      time: true,
      merge_logs: true,
      out_file: "<LOG_DIR>/sgs-api.out.log",
      error_file: "<LOG_DIR>/sgs-api.err.log",
      env: { NODE_ENV: "development" },
      env_production: { NODE_ENV: "production" },
    },
  ],
};
