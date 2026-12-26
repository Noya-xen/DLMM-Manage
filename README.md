# DLMM Manage

## Instalasi 

```bash
sudo apt update
sudo apt install -y git nodejs npm
node --version
npm --version
```

```bash
git clone https://github.com/Noya-xen/DLMM-Manage.git
cd DLMM-Manage
npm install
```

```bash
umask 077
cp -n .env.example .env
chmod 600 .env
nano .env
cp -n user-config.example.json user-config.json
nano user-config.json
```

```bash
npm run check
npm run audit:duplicates
npm run test:manager
npm run check:config
```

## Menjalankan Bot

```bash
npm start
```

## Menjalankan dengan PM2

```bash
sudo npm install -g pm2
pm2 start index.js --name dlmm-manage
pm2 save
pm2 startup
```

## Update Bot

```bash
git pull origin main
npm install
umask 077
cp -n .env.example .env
chmod 600 .env
nano .env
npm run check:config
nano user-config.json
npm run check:config && pm2 restart dlmm-manage
```
