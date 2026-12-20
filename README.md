# DLMM Manage

## Instalasi VPS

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
cp user-config.example.json user-config.json
nano user-config.json
```

```bash
npm run check
npm run audit:duplicates
npm run test:manager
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
pm2 restart dlmm-manage
```
