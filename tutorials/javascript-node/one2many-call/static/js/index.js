/*
 * (C) Copyright 2014-2015 Kurento (http://kurento.org/)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 */

var ws = new WebSocket('wss://' + location.host + '/one2many');
var video;
var webRtcPeer;
var role;
var STATS_INTERVAL_MS = 5000;
var statsInterval;

window.onload = function() {
	console = new Console();
	video = document.getElementById('video');

	document.getElementById('call').addEventListener('click', function() { presenter(); } );
	document.getElementById('viewer').addEventListener('click', function() { viewer(); } );
	document.getElementById('terminate').addEventListener('click', function() { stop(); } );
}

window.onbeforeunload = function() {
	ws.close();
}

ws.onmessage = function(message) {
	var parsedMessage = JSON.parse(message.data);
	console.info('Received message: ' + message.data);

	switch (parsedMessage.id) {
	case 'presenterResponse':
		presenterResponse(parsedMessage);
		break;
	case 'viewerResponse':
		viewerResponse(parsedMessage);
		break;
	case 'stopCommunication':
		dispose();
		break;
	case 'iceCandidate':
		webRtcPeer.addIceCandidate(parsedMessage.candidate)
		break;
	default:
		console.error('Unrecognized message', parsedMessage);
	}
}

function presenterResponse(message) {
	if (message.response != 'accepted') {
		var errorMsg = message.message ? message.message : 'Unknow error';
		console.warn('Call not accepted for the following reason: ' + errorMsg);
		dispose();
	} else {
		webRtcPeer.processAnswer(message.sdpAnswer);
	}
}

function viewerResponse(message) {
	if (message.response != 'accepted') {
		var errorMsg = message.message ? message.message : 'Unknow error';
		console.warn('Call not accepted for the following reason: ' + errorMsg);
		dispose();
	} else {
		webRtcPeer.processAnswer(message.sdpAnswer);
	}
}

function presenter() {
	if (!webRtcPeer) {
		role = 'presenter';
		showSpinner(video);

		var options = {
			localVideo: video,
			onicecandidate : onIceCandidate,
			mediaConstraints: {
				audio: true,
				video: {
					width: 1280,
					height: 720,
					framerate: 30
				}
			}
	    }

		webRtcPeer = kurentoUtils.WebRtcPeer.WebRtcPeerSendonly(options, function(error) {
			if(error) return onError(error);

			this.generateOffer(onOfferPresenter);
		});

		startStatsReporting();
	}
}

function onOfferPresenter(error, offerSdp) {
    if (error) return onError(error);

	var message = {
		id : 'presenter',
		sdpOffer : offerSdp
	};
	sendMessage(message);
}

function viewer() {
	if (!webRtcPeer) {
		role = 'viewer';
		showSpinner(video);

		var options = {
			remoteVideo: video,
			onicecandidate : onIceCandidate
		}

		webRtcPeer = kurentoUtils.WebRtcPeer.WebRtcPeerRecvonly(options, function(error) {
			if(error) return onError(error);

			this.generateOffer(onOfferViewer);
		});

		startStatsReporting();
	}
}

function onOfferViewer(error, offerSdp) {
	if (error) return onError(error)

	var message = {
		id : 'viewer',
		sdpOffer : offerSdp
	}
	sendMessage(message);
}

function onIceCandidate(candidate) {
	   console.log('Local candidate' + JSON.stringify(candidate));

	   var message = {
	      id : 'onIceCandidate',
	      candidate : candidate
	   }
	   sendMessage(message);
}

function stop() {
	if (webRtcPeer) {
		var message = {
				id : 'stop'
		}
		sendMessage(message);
		dispose();
	}
}

function dispose() {
	if (webRtcPeer) {
		webRtcPeer.dispose();
		webRtcPeer = null;
	}
	role = null;
	stopStatsReporting();
	hideSpinner(video);
}

// Complements the server-side stats: the Kurento Media Server only sees each
// leg from its own side, so it can't compute RTT for the presenter (it never
// sends media there, so it never gets a Sender Report to derive RTT from) nor
// jitter for a viewer (jitter is calculated by whoever receives the video,
// i.e. the viewer's own browser). It also never reports frame resolution at
// all. All of that does exist in this browser's own getStats(), so we forward
// it to the server to complete the picture. Resolution is read from the
// outbound/inbound-rtp report (the resolution actually being encoded/decoded
// for the call), not from the local <video> element - a local preview always
// shows the raw camera capture, even if the encoder later downscales it to
// fit the available bandwidth.
function startStatsReporting() {
	stopStatsReporting();
	statsInterval = setInterval(reportClientStats, STATS_INTERVAL_MS);
}

function stopStatsReporting() {
	if (statsInterval) {
		clearInterval(statsInterval);
		statsInterval = null;
	}
}

function reportClientStats() {
	if (!webRtcPeer || !webRtcPeer.peerConnection) return;

	webRtcPeer.peerConnection.getStats(null).then(function(stats) {
		var message = {
			id : 'reportClientStats',
			role : role
		};

		stats.forEach(function(report) {
			var kind = report.kind || report.mediaType;
			if (kind !== 'video') return;

			if (role === 'presenter' && report.type === 'remote-inbound-rtp') {
				message.rttMs = (report.roundTripTime * 1000).toFixed(2);
			} else if (role === 'presenter' && report.type === 'outbound-rtp') {
				if (report.frameWidth && report.frameHeight) {
					message.width = report.frameWidth;
					message.height = report.frameHeight;
				}
			} else if (role === 'viewer' && report.type === 'inbound-rtp') {
				message.jitterMs = (report.jitter * 1000).toFixed(2);
				if (report.frameWidth && report.frameHeight) {
					message.width = report.frameWidth;
					message.height = report.frameHeight;
				}
			}
		});

		if (message.rttMs || message.jitterMs || message.width) {
			sendMessage(message);
		}
	}).catch(function(error) {
		console.error('Error getting local stats: ', error);
	});
}

function sendMessage(message) {
	var jsonMessage = JSON.stringify(message);
	console.log('Sending message: ' + jsonMessage);
	ws.send(jsonMessage);
}

function showSpinner() {
	for (var i = 0; i < arguments.length; i++) {
		arguments[i].poster = './img/transparent-1px.png';
		arguments[i].style.background = 'center transparent url("./img/spinner.gif") no-repeat';
	}
}

function hideSpinner() {
	for (var i = 0; i < arguments.length; i++) {
		arguments[i].src = '';
		arguments[i].poster = './img/webrtc.png';
		arguments[i].style.background = '';
	}
}

/**
 * Lightbox utility (to display media pipeline image in a modal dialog)
 */
$(document).delegate('*[data-toggle="lightbox"]', 'click', function(event) {
	event.preventDefault();
	$(this).ekkoLightbox();
});
