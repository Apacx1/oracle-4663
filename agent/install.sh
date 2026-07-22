#!/usr/bin/env bash
# ORACLE-4663 seller -- one-shot VPS installer for Ubuntu 22.04/24.04.
# Installs Node, fetches this repo, asks for your three secrets, and runs the
# agent as a systemd service so it survives reboots and crashes.
set -e

APP_DIR=/opt/oracle4663
SERVICE=oracle4663

echo "=================================================="
echo "  ORACLE-4663 seller -- VPS install"
echo "=================================================="

[ "$(id -u)" = "0" ] || { echo "Run as root:  sudo bash install.sh"; exit 1; }

echo "-- installing Node.js 22 and git"
apt-get update -qq
apt-get install -y -qq curl git ca-certificates >/dev/null
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -c2-3)" -lt 20 ] 2>/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1
  apt-get install -y -qq nodejs >/dev/null
fi
echo "   node $(node -v)"

echo "-- fetching code"
rm -rf "$APP_DIR"
git clone --depth 1 -q https://github.com/Apacx1/oracle-4663 "$APP_DIR"
cd "$APP_DIR/agent"
npm install --omit=dev --silent

echo
echo "Now paste your three SELLER values."
echo "They are written to $APP_DIR/agent/.env (root-only) and nowhere else."
echo
read -rp "  Wallet address (0x...) : " ADDR
read -rp "  EVM wallet id          : " WID
echo   "  Signer key (paste, then press return):"
read -r KEY

# Strip PEM headers/whitespace -- Privy wants bare base64.
CLEAN=$(printf '%s' "$KEY" | sed -e 's/-----[^-]*-----//g' | tr -d ' \t\n\r')

cat > .env <<ENV
ACP_WALLET_ADDRESS=$ADDR
ACP_WALLET_ID=$WID
ACP_SIGNER_PRIVATE_KEY=$CLEAN
ORACLE_API_BASE=https://api.oracle4663.com
ORACLE_API_TIMEOUT_MS=20000
ACP_CHAIN_ID=4663
ENV
chmod 600 .env

echo "-- verifying the signer key"
node -e '
import("./normalize-key.mjs").then(m=>{
  const fs=require("fs");
  const v=fs.readFileSync(".env","utf8").match(/^ACP_SIGNER_PRIVATE_KEY=(.*)$/m)[1];
  const err=m.validate(m.normalise(v).body);
  if(err){console.error("   KEY INVALID: "+err);process.exit(1);}
  console.log("   key ok (validated by Privy parser)");
});'

echo "-- installing systemd service"
cat > /etc/systemd/system/$SERVICE.service <<UNIT
[Unit]
Description=ORACLE-4663 ACP seller agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR/agent
ExecStart=/usr/bin/node agent.js
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now $SERVICE >/dev/null 2>&1
sleep 4

echo
echo "=================================================="
systemctl is-active --quiet $SERVICE && echo "  RUNNING" || echo "  NOT RUNNING -- see logs below"
echo "=================================================="
echo
echo "  Live logs :  journalctl -u $SERVICE -f"
echo "  Restart   :  systemctl restart $SERVICE"
echo "  Stop      :  systemctl stop $SERVICE"
echo
journalctl -u $SERVICE -n 15 --no-pager
