import express from "express";
import { socketConnection } from "./websocket/connection";
import { BlockscoutController } from "./blockscout/controller";

const Routes = async (router: express.Router) => {
  router.get("/getJSON", BlockscoutController.getJSON);

  const socket = await socketConnection();
}

export { Routes };