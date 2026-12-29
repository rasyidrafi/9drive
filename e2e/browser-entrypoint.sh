#!/bin/sh
set -eu
mkdir -p "$HOME/.pki/nssdb"
certutil -N -d "sql:$HOME/.pki/nssdb" --empty-password
certutil -A -d "sql:$HOME/.pki/nssdb" -n 9drive-e2e-ca -t 'C,,' -i /s3-trust/ca.crt
mkdir -p "$HOME/.local/share/pki"
ln -s "$HOME/.pki/nssdb" "$HOME/.local/share/pki/nssdb"
exec "$@"
