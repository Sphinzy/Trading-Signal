module.exports = {
  apps: [
    {
      name: 'ict-signal-bot',
      script: 'index.js',
      cwd: '/opt/ict-telegram-signal-bot',
      instances: 1, // single instance required for JSON file writes + scheduler exclusivity
      autorestart: true,
      watch: false,
      max_restarts: 20,
      restart_delay: 5000,
      max_memory_restart: '512M',
      env_file: '.env',
      env: {
        NODE_ENV: 'production',
      },
      out_file: './logs/bot.log',
      error_file: './logs/bot-error.log',
      merge_logs: true,
      time: false, // pino already emits ISO timestamps
    },
  ],
};
