import WebSocket from 'ws';
import config from '../config/config';
import { ACTIONS } from './common/feed';
import { Types, SortedCollection, Maybe, timestamp, sleep, FeedMessage, VERSION } from "./common";
import { ChainData, Node } from './state';

global.state_data = {
	status: 'offline',
	best: 0 as Types.BlockNumber,
	finalized: 0 as Types.BlockNumber,
	blockTimestamp: 0 as Types.Timestamp,
	blockAverage: null,
	timeDiff: 0 as Types.Milliseconds,

	chains: new Map(),
	nodes: new SortedCollection(Node.compare),
	chainStats: null,
}

const CONNECTION_TIMEOUT_BASE = (1000 * 5) as Types.Milliseconds; // 5 seconds
const CONNECTION_TIMEOUT_MAX = (1000 * 60 * 5) as Types.Milliseconds; // 5 minutes
const MESSAGE_TIMEOUT = (1000 * 60) as Types.Milliseconds; // 60 seconds

const trySocket = async (): Promise<Maybe<WebSocket>> => {
	return new Promise<Maybe<WebSocket>>((resolve) => {
		function clean() {
			socket.removeEventListener('open', onSuccess);
			socket.removeEventListener('close', onFailure);
			socket.removeEventListener('error', onFailure);
		}

		function onSuccess() {
			clean(); resolve(socket);
		}

		function onFailure() {
			clean(); resolve(null);
		}

		const socket: WebSocket = new WebSocket(config.TELEMETRY_SOCKET);

		socket.binaryType = 'arraybuffer';
		socket.addEventListener('open', onSuccess);
		socket.addEventListener('error', onFailure);
		socket.addEventListener('close', onFailure);
	});
}

const getSocket = async (): Promise<WebSocket> => {
	let socket = await trySocket();
	let timeout = CONNECTION_TIMEOUT_BASE;

	while (!socket) {
		await sleep(timeout);
		timeout = Math.min(timeout * 2, CONNECTION_TIMEOUT_MAX) as Types.Milliseconds;
		socket = await trySocket();
	}

	return socket;
}

const resettableTimeout = (onExpired: () => void, timeoutMs: Types.Milliseconds) => {
	let timer = setTimeout(onExpired, timeoutMs);

	return {
		reset() {
			clearTimeout(timer);
			timer = setTimeout(onExpired, timeoutMs);
		},
		cancel() {
			clearTimeout(timer);
		}
	}
}

type ResettableTimeout = ReturnType<typeof resettableTimeout>;

const socketConnection = async () => {
	try {
		const utf8decoder = new TextDecoder('utf-8');
		const socket = await getSocket();
		console.log('Socket_Connected!!');

		// timer which will force a reconnection if no message is seen for a while
		let messageTimeout: Maybe<ResettableTimeout> = null;
		// id sent to the backend used to pair responses
		let pingId = 0;
		// timeout handler for ping messages
		let pingTimeout: NodeJS.Timer | any;
		// timestamp at which the last ping has been sent
		let pingSent: Types.Timestamp | any = null;

		const clean = () => {
			clearTimeout(pingTimeout);
			pingSent = null;
			messageTimeout?.cancel();
			messageTimeout = null;

			socket.removeEventListener('message', handleFeedData);
			socket.removeEventListener('close', handleDisconnect);
			socket.removeEventListener('error', handleDisconnect);
		}

		const handleDisconnect = () => {
			global.state_data.status = 'offline';
			clean()
			socket.close();
			socketConnection();
			console.warn('Disconnecting; will attempt reconnect');
		}

		const pong = (id: number) => {
			if (!pingSent) {
				console.error('Received a pong without sending a ping first');

				handleDisconnect();
				return;
			}

			if (id !== pingId) {
				console.error('pingId differs');
				handleDisconnect();
			}

			const latency = timestamp() - pingSent;
			console.log(`Ping latency: ${latency}ms`);

			pingSent = null;

			// Schedule a new ping to be sent at least 30s after the last one:
			pingTimeout = setTimeout(ping, Math.max(0, MESSAGE_TIMEOUT / 2 - latency));
		}

		const ping = () => {
			if (pingSent) {
				handleDisconnect();
			}

			if (!pingSent) {
				pingId += 1;
				pingSent = timestamp();
				socket.send(`ping:${pingId}`);
			}
		}

		const newVersion = () => {
			global.state_data.status = 'upgrade-requested';
			clean();

			// Force reload from the server
			setTimeout(() => handleDisconnect(), 3000);
		}

		const subscribe = (chain: Types.GenesisHash) => {
			socket.send(`subscribe:${chain}`);
		}

		const autoSubscribe = () => {
			const { chains } = global.state_data;

			let topChain: Maybe<ChainData> = null;
			for (const chain of chains.values()) {
				if (!topChain || chain.nodeCount > topChain.nodeCount) {
					topChain = chain;
				}
			}

			if (topChain) {
				subscribe(topChain.genesisHash);
			}
		}

		const handleMessages = (messages: FeedMessage.Message[]) => {
			messageTimeout?.reset();
			const { nodes, chains } = global.state_data;
			const nodesStateRef = nodes.ref;

			for (const message of messages) {
				switch (message.action) {
					case ACTIONS.FeedVersion: {
						if (message.payload !== VERSION) {
							return newVersion();
						}

						break;
					}

					case ACTIONS.BestBlock: {
						const [best, blockTimestamp, blockAverage] = message.payload;
						nodes.mutEach((node) => node.newBestBlock());
						global.state_data.best = best;
						global.state_data.blockTimestamp = blockTimestamp;
						global.state_data.blockAverage = blockAverage;

						break;
					}

					case ACTIONS.BestFinalized: {
						const [finalized /*, hash */] = message.payload;
						global.state_data.finalized = finalized;

						break;
					}

					case ACTIONS.AddedNode: {
						const [id, nodeDetails, nodeStats, nodeIO, nodeHardware, blockDetails, location, startupTime] = message.payload;
						const node = new Node(false, id, nodeDetails, nodeStats, nodeIO, nodeHardware, blockDetails, location, startupTime);
						nodes.add(node);

						break;
					}

					case ACTIONS.RemovedNode: {
						const id = message.payload;
						nodes.remove(id);

						break;
					}

					case ACTIONS.StaleNode: {
						const id = message.payload;
						nodes.mutAndSort(id, (node) => node.setStale(true));

						break;
					}

					case ACTIONS.LocatedNode: {
						const [id, lat, lon, city] = message.payload;
						nodes.mutAndMaybeSort(id, (node) => node.updateLocation([lat, lon, city]), false)

						break;
					}

					case ACTIONS.ImportedBlock: {
						const [id, blockDetails] = message.payload;
						nodes.mutAndSort(id, (node) => node.updateBlock(blockDetails));

						break;
					}

					case ACTIONS.FinalizedBlock: {
						const [id, height, hash] = message.payload;
						nodes.mutAndMaybeSort(id, (node) => node.updateFinalized(height, hash), false);

						break;
					}

					case ACTIONS.NodeStats: {
						const [id, nodeStats] = message.payload;
						nodes.mutAndMaybeSort(id, (node) => node.updateStats(nodeStats), false);

						break;
					}

					case ACTIONS.NodeHardware: {
						const [id, nodeHardware] = message.payload;
						nodes.mutAndMaybeSort(id, (node) => node.updateHardware(nodeHardware), false);

						break;
					}

					case ACTIONS.NodeIO: {
						const [id, nodeIO] = message.payload;
						nodes.mutAndMaybeSort(id, (node) => node.updateIO(nodeIO), false);

						break;
					}

					case ACTIONS.TimeSync: {
						global.state_data.timeDiff = (timestamp() - message.payload) as Types.Milliseconds;

						break;
					}

					case ACTIONS.AddedChain: {
						const [label, genesisHash, nodeCount] = message.payload;
						const chain = chains.get(genesisHash);

						if (chain) {
							chain.nodeCount = nodeCount;
						} else {
							chains.set(genesisHash, { label, genesisHash, nodeCount });
						}

						global.state_data.chains = chains;

						break;
					}

					case ACTIONS.RemovedChain: {
						chains.delete(message.payload);

						break;
					}

					case ACTIONS.SubscribedTo: {
						nodes.clear();
						global.state_data.nodes = nodes;

						break;
					}

					case ACTIONS.UnsubscribedFrom: {
						// if (global.state_data.subscribed === message.payload) {
						// 	nodes.clear();

						// 	this.appUpdate({ subscribed: null, nodes });
						// }

						break;
					}

					case ACTIONS.Pong: {
						pong(Number(message.payload));

						break;
					}

					case ACTIONS.ChainStatsUpdate: {
						global.state_data.chainStats = message.payload;
						break;
					}

					default: {
						break;
					}
				}
			}

			// console.log(nodes.hasChangedSince(nodesStateRef));
			if (nodes.hasChangedSince(nodesStateRef)) {
				global.state_data.nodes = nodes;
			}

			autoSubscribe();
		}

		const handleFeedData = (event: any) => {
			let data: FeedMessage.Data;

			if (typeof event.data === 'string') {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				data = event.data as any as FeedMessage.Data;
			} else {
				const u8aData = new Uint8Array(event.data);

				// Future-proofing for when we switch to binary feed
				if (u8aData[0] === 0x00) {
					return newVersion();
				}

				const str = utf8decoder.decode(event.data);

				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				data = str as any as FeedMessage.Data;
			}

			handleMessages(FeedMessage.deserialize(data));
		}

		const bindSocket = async () => {
			// Disconnect if no messages are received in 60s:
			messageTimeout = resettableTimeout(handleDisconnect, MESSAGE_TIMEOUT)

			// Ping periodically to keep the above happy even if no other data is coming in:
			ping();

			if (!!global.state_data.nodes) {
				global.state_data.nodes.clear();
			}

			global.state_data.status = "online";
			socket.addEventListener('message', handleFeedData);
			socket.addEventListener('close', handleDisconnect);
			socket.addEventListener('error', handleDisconnect);
		}

		bindSocket();
	} catch (err) {
		socketConnection();
	}
}

// const socketConnection = async () => {
// 	// return new Promise((resolve, reject) => {
// 	// 	try {
// 	// 		// console.log("socket_connet:", config.TELEMETRY_SOCKET);
// 	// 		const socket: WebSocket = new WebSocket(config.TELEMETRY_SOCKET);

// 	// 		socket.on('open', () => {
// 	// 			resolve(socket); // Connected to WebSocket server
// 	// 		})

// 	// 		// socket.on('message', (data) => {
// 	// 		// 	console.log('Message from server:', data.toString());
// 	// 		// })

// 	// 		// Handle other events as needed
// 	// 		socket.on('close', () => {
// 	// 			reject("Disconnected from WebSocket server");
// 	// 		})

// 	// 		socket.on('error', (err) => {
// 	// 			throw new Error(err.message);
// 	// 		})
// 	// 	} catch (err) {
// 	// 		reject(err.message);
// 	// 	}
// 	// })
// }

export { socketConnection }