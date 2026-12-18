#!/usr/bin/env bash
set -euo pipefail

# Ubuntu 22.04 / 24.04 installation helper for the ICT XAUUSD Telegram Signal Bot.
# Run as root from the cloned/copied repository directory.

APP_DIR="/opt/ict-telegram-signal-bot"
ENV_FILE="/etc/ict-bot.env"
SERVICE_USER="ictbot"

if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'parseInt(process.versions.node,10)')" -lt 22 ]; then
  echo "Installing Node.js 24 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

mkdir -p "$APP_DIR/data" "$APP_DIR/logs"
cp -a server.js package.json package-lock.json .env.example src config scripts backtesting deploy "$APP_DIR/"
cd "$APP_DIR"
npm ci --omit=dev
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

if [ ! -f "$ENV_FILE" ]; then
  cp "$APP_DIR/.env.example" "$ENV_FILE"
  chown root:"$SERVICE_USER" "$ENV_FILE"
  chmod 640 "$ENV_FILE"
  echo "Created $ENV_FILE — edit it with dedicated credentials before starting."
fi

cp "$APP_DIR/deploy/ict-bot.service" /etc/systemd/system/ict-bot.service
cp "$APP_DIR/deploy/logrotate.conf" /etc/logrotate.d/ict-bot
systemctl daemon-reload
systemctl enable ict-bot

echo "Install complete. Next steps:"
echo "  1. Edit $ENV_FILE (keep DRY_RUN=true until verified)."
echo "  2. Run: sudo -u $SERVICE_USER bash -c 'set -a; source $ENV_FILE; set +a; cd $APP_DIR && npm run check:provider -- --write'"
echo "  3. Start: systemctl start ict-bot && systemctl status ict-bot"
