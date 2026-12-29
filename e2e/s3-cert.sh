#!/bin/sh
set -eu
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=9drive-e2e-ca \
  -keyout /tmp/ca.key -out /trust/ca.crt >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj /CN=s3 \
  -keyout /server/server.key -out /tmp/server.csr >/dev/null 2>&1
printf 'subjectAltName=DNS:s3\nextendedKeyUsage=serverAuth\n' > /tmp/extensions
openssl x509 -req -in /tmp/server.csr -CA /trust/ca.crt -CAkey /tmp/ca.key \
  -CAcreateserial -days 1 -extfile /tmp/extensions -out /server/server.crt >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj /CN=127.0.0.1 \
  -keyout /coordinator/server.key -out /tmp/coordinator.csr >/dev/null 2>&1
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > /tmp/extensions
openssl x509 -req -in /tmp/coordinator.csr -CA /trust/ca.crt -CAkey /tmp/ca.key \
  -CAcreateserial -days 1 -extfile /tmp/extensions -out /coordinator/server.crt >/dev/null 2>&1
chmod 644 /trust/ca.crt /coordinator/server.crt
chmod 600 /coordinator/server.key
rm -f /tmp/ca.key /tmp/server.csr /tmp/coordinator.csr /trust/ca.srl
