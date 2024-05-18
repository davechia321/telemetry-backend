import cors from "cors";
import express from "express";
import bodyParser from "body-parser";
import rateLimit from 'express-rate-limit';
import fileUpload from 'express-fileupload';

// External Modules
import { Routes } from "./Routes";
import { setlog } from "./utils/setlog";
import config from './config/config';

// Get router
const router: express.Router = express.Router();
const app: express.Express = express();
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20000, // Limit each IP to 100 requests per `window` (here, per 15 minutes)
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
})

// Body parser middleware
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());
app.use(fileUpload({ limits: { fileSize: 50 * 1024 * 1024 } }));

// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(cors({ origin: "*", methods: ["POST", "GET"] }));
app.use(express.json());
app.use(limiter)

// API Router
Routes(router);
app.use("/api", router);

app.listen(config.PORT, () => {
  setlog(`Server listening on ${config.PORT} port`);
})

export default app;