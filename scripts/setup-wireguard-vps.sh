#!/usr/bin/env bash
# WireGuard VPS Server Setup Script (Ubuntu 22.04/24.04 & Debian 12+)
# Generates fresh keys on the server — no hardcoded secrets.
# Usage: sudo bash setup-wireguard-vps.sh

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: Run this script as root (sudo bash $0)." >&2
  exit 1
fi

WG_IFACE="${WG_IFACE:-wg0}"
WG_PORT="${WG_PORT:-51820}"
WG_SERVER_CIDR="${WG_SERVER_CIDR:-10.8.0.1/24}"
WG_CLIENT_IP="${WG_CLIENT_IP:-10.8.0.2/32}"
WG_DNS="${WG_DNS:-1.1.1.1, 9.9.9.9}"
WAN_IFACE="${WAN_IFACE:-$(ip route show default | awk '/default/ {print $5; exit}')}"

if [[ -z "${WAN_IFACE}" ]]; then
  echo "Error: Could not detect default WAN network interface. Set WAN_IFACE manually." >&2
  exit 1
fi

echo "==> Installing WireGuard tools..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard wireguard-tools iptables curl

umask 077
mkdir -p /etc/wireguard

if [[ -f "/etc/wireguard/${WG_IFACE}.conf" ]]; then
  echo "Error: /etc/wireguard/${WG_IFACE}.conf already exists. Remove or back it up first." >&2
  exit 1
fi

echo "==> Generating WireGuard server, client, and preshared keys..."
SERVER_PRIV="$(wg genkey)"
SERVER_PUB="$(printf '%s' "${SERVER_PRIV}" | wg pubkey)"
CLIENT_PRIV="$(wg genkey)"
CLIENT_PUB="$(printf '%s' "${CLIENT_PRIV}" | wg pubkey)"
PSK="$(wg genpsk)"

cat > "/etc/wireguard/${WG_IFACE}.conf" <<EOF
[Interface]
Address = ${WG_SERVER_CIDR}
ListenPort = ${WG_PORT}
PrivateKey = ${SERVER_PRIV}
SaveConfig = false

PostUp = iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -j ACCEPT; iptables -t nat -A POSTROUTING -o ${WAN_IFACE} -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -j ACCEPT; iptables -t nat -D POSTROUTING -o ${WAN_IFACE} -j MASQUERADE

[Peer]
# Primary Web Bot Host Client
PublicKey = ${CLIENT_PUB}
PresharedKey = ${PSK}
AllowedIPs = ${WG_CLIENT_IP}
EOF

chmod 600 "/etc/wireguard/${WG_IFACE}.conf"

echo "==> Enabling IPv4 packet forwarding..."
cat > /etc/sysctl.d/99-wireguard.conf <<EOF
net.ipv4.ip_forward = 1
EOF
sysctl --system >/dev/null

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Allowing UDP/${WG_PORT} in UFW..."
  ufw allow "${WG_PORT}/udp"
fi

echo "==> Enabling and starting wg-quick@${WG_IFACE}..."
systemctl enable --now "wg-quick@${WG_IFACE}"

SERVER_IP="$(curl -4 -fsS https://api.ipify.org || echo '<YOUR_VPS_PUBLIC_IP>')"

echo ""
echo "=================================================================="
echo " WireGuard Server is UP on ${WAN_IFACE} (UDP port ${WG_PORT})"
echo "=================================================================="
echo "Enter these values in the Web Bot VPN Control Panel (Add Profile):"
echo "  Endpoint          : ${SERVER_IP}:${WG_PORT}"
echo "  Client Address    : ${WG_CLIENT_IP}"
echo "  Server Public Key : ${SERVER_PUB}"
echo "  Client Private Key: ${CLIENT_PRIV}"
echo "  Preshared Key     : ${PSK}"
echo "  DNS               : ${WG_DNS}"
echo "  Routing Mode      : split (e.g. 10.8.0.0/24) OR full (0.0.0.0/0, ::/0)"
echo "=================================================================="
echo "IMPORTANT: Copy these keys securely and clear your terminal history."
