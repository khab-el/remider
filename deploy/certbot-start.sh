#!/bin/sh
set -eu

trap 'exit 0' TERM INT

while :; do
  if [ -r "/etc/letsencrypt/live/$APP_DOMAIN/fullchain.pem" ]; then
    if certbot renew --cert-name "$APP_DOMAIN" --non-interactive --quiet; then
      delay=43200
    else
      echo "Certificate renewal failed for $APP_DOMAIN; retrying in one hour" >&2
      delay=3600
    fi
  elif certbot certonly --webroot --webroot-path /var/www/certbot --domain "$APP_DOMAIN" \
      --email "$LETSENCRYPT_EMAIL" --agree-tos --no-eff-email --non-interactive --keep-until-expiring; then
    echo "Certificate issued for $APP_DOMAIN"
    delay=43200
  else
    echo "Certificate issuance failed for $APP_DOMAIN; check DNS and port 80. Retrying in 15 minutes" >&2
    delay=900
  fi
  sleep "$delay" &
  wait "$!"
done
