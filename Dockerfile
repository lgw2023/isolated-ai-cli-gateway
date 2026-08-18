FROM codex-qa:minimal-no-token-stats

USER root

RUN mv /usr/local/bin/codex /usr/local/bin/codex-real \
    && mkdir -p /usr/local/lib/codex-qa

COPY --chmod=0755 codex-token-stats.js /usr/local/lib/codex-qa/codex-token-stats.js

RUN ln -s /usr/local/lib/codex-qa/codex-token-stats.js /usr/local/bin/codex \
    && codex --version

LABEL org.opencontainers.image.title="Codex QA with token statistics" \
      org.opencontainers.image.description="Isolated Codex QA image with human-readable input, cached-input, output, and reasoning token statistics for codex exec"
