import { createCanvas, joinSession } from '@github/copilot-sdk/extension';
import { createMapCanvas } from './lib/mapCanvas.mjs';
import { CanvasServer } from './lib/server.mjs';
import { createTimelineCanvas, createUsageCanvas } from './lib/sessionCanvas.mjs';
import declaration from './extension.json' with { type: 'json' };

let joinedSession;
const server = new CanvasServer({ log: (message) => joinedSession?.log(message, { level: 'error' }) });
const controllers = {
	'agent-insights-map': createMapCanvas(server),
	'agent-insights-timeline': createTimelineCanvas(server),
	'agent-insights-usage': createUsageCanvas(server),
};

const canvases = declaration.canvases.map((canvas) => {
	const controller = controllers[canvas.id];
	return createCanvas({
		...canvas,
		...(canvas.actions
			? { actions: canvas.actions.map((action) => ({ ...action, handler: controller.actions[action.name] })) }
			: {}),
		open: controller.open,
		onClose: controller.onClose,
	});
});

joinedSession = await joinSession({ canvases: { definitions: canvases } });
