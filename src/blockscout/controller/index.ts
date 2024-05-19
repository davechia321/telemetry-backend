import { Response, Request } from "express";

const BlockscoutController = {
	getJSON: async (req: Request, res: Response) => {
		console.log(global.state_data)
		
		return res.json(global.state_data);
	},
}

export { BlockscoutController };