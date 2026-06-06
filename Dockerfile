FROM node:20-slim

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .

# Carpeta para guardar sesión de WhatsApp
RUN mkdir -p /data/auth_info
ENV AUTH_FOLDER=/data/auth_info

CMD ["node", "index.js"]
