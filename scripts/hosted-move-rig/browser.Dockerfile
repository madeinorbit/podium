# The rig's browser (rig.sh browser): the machine image plus the system libraries Playwright's
# Chromium needs on Ubuntu 24.04. The browser itself is the host's Playwright download, mounted.
FROM podium-move-rig-machine:local
RUN apt-get update && apt-get install -y --no-install-recommends \
      libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
      libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 \
      libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
      fonts-liberation fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
