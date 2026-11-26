FROM node:20-bookworm-slim

# Install Python 3 and Google OR-Tools (Debian Bookworm provides glibc needed by ortools wheels)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
  && pip3 install --no-cache-dir --break-system-packages ortools==9.15.6755 \
  && python3 -c "import ortools; print('Verified OR-Tools', ortools.__version__)" \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# This repo ignores package-lock.json in .gitignore, so install from package.json
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY . .

ENV NODE_ENV=production
ENV PYTHON_BIN=python3

EXPOSE 5000

CMD ["npm", "start"]
