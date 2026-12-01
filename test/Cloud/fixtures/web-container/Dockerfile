# The container form of Cloud.Service, live (test/Cloud/live/Websites.live.test.ts):
# busybox's httpd on $PORT, serving www/ plus the env's GREETING at /greeting.txt.
FROM busybox:1.37.0
COPY www /www
CMD ["sh", "-c", "echo \"$GREETING\" > /www/greeting.txt && exec httpd -f -v -p \"${PORT:-8080}\" -h /www"]
