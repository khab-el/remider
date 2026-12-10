#!/bin/sh
set -eu

export LC_ALL=C
if [ "${#APP_DOMAIN}" -gt 253 ] || ! printf '%s\n' "$APP_DOMAIN" |
    grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
  echo "APP_DOMAIN must be a lowercase DNS hostname without a scheme, port or path" >&2
  exit 1
fi

render() {
  envsubst '${APP_DOMAIN}' < "/opt/reminder/nginx-$1.conf" > /etc/nginx/conf.d/default.conf
}

render bootstrap
nginx -t
nginx -g 'daemon off;' &
nginx_pid=$!
trap 'kill -QUIT "$nginx_pid" 2>/dev/null || true; wait "$nginx_pid" || true; exit 0' TERM INT QUIT

certificate="/etc/letsencrypt/live/$APP_DOMAIN/fullchain.pem"
private_key="/etc/letsencrypt/live/$APP_DOMAIN/privkey.pem"
loaded_hash=
while kill -0 "$nginx_pid" 2>/dev/null; do
  if [ -r "$certificate" ] && [ -r "$private_key" ]; then
    current_hash=$(sha256sum "$certificate" "$private_key" | sha256sum)
    if [ "$current_hash" != "$loaded_hash" ]; then
      render tls
      if nginx -t; then
        nginx -s reload
        loaded_hash=$current_hash
        echo "HTTPS certificate loaded for $APP_DOMAIN"
      else
        echo "Cannot load HTTPS certificate for $APP_DOMAIN; retrying" >&2
        if [ -z "$loaded_hash" ]; then render bootstrap; fi
      fi
    fi
  fi
  sleep 10 &
  wait "$!" || true
done
wait "$nginx_pid"
