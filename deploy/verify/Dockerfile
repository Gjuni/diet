# 배포 스크립트 검증용 이미지: 운영과 같은 Ubuntu 24.04 + apt 의 PostgreSQL 16
#   docker build -t jjanfit-sim:pg16 deploy/verify
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-16 postgresql-client-16 jq curl sudo ca-certificates python3 util-linux findutils \
 && rm -rf /var/lib/apt/lists/*
CMD ["sleep", "infinity"]
