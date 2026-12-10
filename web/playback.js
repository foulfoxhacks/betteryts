// Official IFrame player error classification and bounded API loading.
export function iframeError(code) {
	switch (Number(code)) {
		case 2: return { message: "Invalid video identifier (2).", retry: false };
		case 5: return { message: "The HTML5 player could not play this video (5).", retry: true };
		case 100: return { message: "This video is unavailable or private (100).", retry: false };
		case 101:
		case 150: return { message: "The video owner does not permit embedded playback (" + code + ").", retry: false };
		case 153: return { message: "YouTube could not identify this embedded client (153).", retry: false };
		default: return { message: "YouTube player error (" + String(code) + ").", retry: true };
	}
}

export function createIframeApiLoader(win, doc, timeoutMs = 15000) {
	let pending;
	return function load() {
		if (win.YT?.Player) return Promise.resolve();
		if (pending) return pending;
		const attempt = new Promise((resolve, reject) => {
			const script = doc.createElement("script");
			script.src = "https://www.youtube.com/iframe_api";
			script.async = true;
			let done = false;
			const previous = win.onYouTubeIframeAPIReady;
			const finish = (error) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				script.onerror = null;
				if (win.onYouTubeIframeAPIReady === ready) win.onYouTubeIframeAPIReady = previous;
				if (error) {
					script.remove();
					reject(error);
				} else resolve();
			};
			const ready = () => {
				if (win.YT?.Player) finish();
				else finish(new Error("YouTube player API did not initialize"));
			};
			const timer = setTimeout(() => finish(new Error("YouTube player API timed out")), timeoutMs);
			win.onYouTubeIframeAPIReady = ready;
			script.onerror = () => finish(new Error("Couldn't load the YouTube player"));
			try { doc.head.append(script); } catch (error) { finish(error); }
		});
		pending = attempt.catch((error) => { pending = undefined; throw error; });
		return pending;
	};
}
