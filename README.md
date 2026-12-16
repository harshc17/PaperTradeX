# PaperTradeX

PaperTradeX is a paper-trading app for Indian stocks, ETFs and market indices. It lets users practise trades and track a simulated portfolio.

## Stack

- Frontend: Next.js and TypeScript
- Backend: Express and Socket.IO
- Data: MongoDB with Mongoose

## Run locally

Requirements: Node.js 22 and a MongoDB database.

```bash
npm run install:all
cp backend/.env.example backend/.env
```

Set `MONGODB_URI` and `JWT_SECRET` in `backend/.env`, then start the app:

```bash
npm start
```

## Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) for Render, Railway and Vercel configuration.

PaperTradeX simulates trades and does not place brokerage orders.
