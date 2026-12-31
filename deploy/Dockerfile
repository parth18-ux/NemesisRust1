# One image for the API, the scoring workers, the watcher and the pilot tools.
#   docker build -f deploy/Dockerfile -t rusetect .
FROM rust:1.97.0-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
# compiled into the server (ASSETS in crates/rusetect-server/src/lib.rs)
COPY service service
COPY fixtures fixtures
COPY results/message_model_eval.json results/
COPY research/out/sanctions_eval*.json research/out/payee_check_eval*.json research/out/
RUN cargo build --release -p rusetect-server --bins

FROM debian:trixie-slim
# root certificates for the AI providers' HTTPS (the adapters trust only the system store)
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/target/release/rusetect-server /src/target/release/rusetect-worker /src/target/release/rusetect-replay /src/target/release/rusetect-watch /src/target/release/rusetect-pilot /usr/local/bin/
COPY service service
COPY fixtures fixtures
COPY results results
COPY research/out/sanctions_eval*.json research/out/payee_check_eval*.json research/out/
ENV RUSETECT_ROOT=/app HOST=0.0.0.0 PORT=8000
EXPOSE 8000
# run as an unprivileged user
RUN useradd --system --uid 10001 rusetect
USER rusetect
CMD ["rusetect-server"]
