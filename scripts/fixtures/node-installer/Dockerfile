FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f

ARG BIRD_VERSION=2.17.5
ARG BIRD_SHA256=35f4cf658c1bea1fb2798123fd7911908f279df209bc9209431be8b9485ca96b
ENV container=docker
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       systemd systemd-sysv bird2 curl iproute2 flex bison libreadline-dev \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 --max-time 120 "https://bird.nic.cz/download/bird-${BIRD_VERSION}.tar.gz" -o /tmp/bird.tar.gz \
    && echo "${BIRD_SHA256}  /tmp/bird.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/bird.tar.gz -C /tmp \
    && cd "/tmp/bird-${BIRD_VERSION}" \
    && ./configure --prefix=/usr --sysconfdir=/etc/bird --localstatedir=/var --runstatedir=/run/bird \
    && make -j4 && make install \
    && rm -rf /tmp/bird*

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
