echo "starting $(cat /www/api/version)"
echo "ready on 8080" >&2
exec httpd -f -p 8080 -h /www
