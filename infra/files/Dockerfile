# serv (https://github.com/codemonkey800/serv), the file server behind
# files.lilnas.io, plus ffmpeg. The official image leaves ffmpeg out, and
# without it there are no video thumbnails or video metadata.
FROM ghcr.io/codemonkey800/serv:0.6.0
USER root
RUN apk add --no-cache ffmpeg
USER 1000:1000
