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

var path = require('path');
var url = require('url');
var express = require('express');
var minimist = require('minimist');
var ws = require('ws');
var kurento = require('kurento-client');
var fs    = require('fs');
var https = require('https');

var argv = minimist(process.argv.slice(2), {
    default: {
        as_uri: 'https://localhost:8443/',
        ws_uri: 'ws://localhost:8888/kurento'
    }
});

var options =
{
  key:  fs.readFileSync('keys/server.key'),
  cert: fs.readFileSync('keys/server.crt')
};

var app = express();

/*
 * Definition of global variables.
 */
var idCounter = 0;
var candidatesQueue = {};
var kurentoClient = null;
var presenter = null;
var viewers = [];
var noPresenterMessage = 'No active presenter. Try again later...';
var STATS_INTERVAL_MS = 5000;
var lastByteCounts = {};

// KMS defaults are very conservative (MaxVideoSendBandwidth = 500 kbps), which
// caps the media it relays out to each viewer well below what a modern
// camera/network can do. Bandwidth params must be set before SDP negotiation
// and can't change afterwards, so these are applied right after each
// WebRtcEndpoint is created.
var MAX_VIDEO_BANDWIDTH_KBPS = 12000;
var MIN_VIDEO_BANDWIDTH_KBPS = 2000;

/*
 * Server startup
 */
var asUrl = url.parse(argv.as_uri);
var port = asUrl.port;
var server = https.createServer(options, app).listen(port, function() {
    console.log('Kurento Tutorial started');
    console.log('Open ' + url.format(asUrl) + ' with a WebRTC capable browser');
});

var wss = new ws.Server({
    server : server,
    path : '/one2many'
});

function nextUniqueId() {
	idCounter++;
	return idCounter.toString();
}

/*
 * Management of WebSocket messages
 */
wss.on('connection', function(ws) {

	var sessionId = nextUniqueId();
	console.log('Connection received with sessionId ' + sessionId);

    ws.on('error', function(error) {
        console.log('Connection ' + sessionId + ' error');
        stop(sessionId);
    });

    ws.on('close', function() {
        console.log('Connection ' + sessionId + ' closed');
        stop(sessionId);
    });

    ws.on('message', function(_message) {
        var message = JSON.parse(_message);
        console.log('Connection ' + sessionId + ' received message ', message);

        switch (message.id) {
        case 'presenter':
			startPresenter(sessionId, ws, message.sdpOffer, function(error, sdpAnswer) {
				if (error) {
					return ws.send(JSON.stringify({
						id : 'presenterResponse',
						response : 'rejected',
						message : error
					}));
				}
				ws.send(JSON.stringify({
					id : 'presenterResponse',
					response : 'accepted',
					sdpAnswer : sdpAnswer
				}));
			});
			break;

        case 'viewer':
			startViewer(sessionId, ws, message.sdpOffer, function(error, sdpAnswer) {
				if (error) {
					return ws.send(JSON.stringify({
						id : 'viewerResponse',
						response : 'rejected',
						message : error
					}));
				}

				ws.send(JSON.stringify({
					id : 'viewerResponse',
					response : 'accepted',
					sdpAnswer : sdpAnswer
				}));
			});
			break;

        case 'stop':
            stop(sessionId);
            break;

        case 'onIceCandidate':
            onIceCandidate(sessionId, message.candidate);
            break;

        case 'reportClientStats':
            onReportClientStats(sessionId, message);
            break;

        default:
            ws.send(JSON.stringify({
                id : 'error',
                message : 'Invalid message ' + message
            }));
            break;
        }
    });
});

/*
 * Definition of functions
 */

// Recover kurentoClient for the first time.
function getKurentoClient(callback) {
    if (kurentoClient !== null) {
        return callback(null, kurentoClient);
    }

    kurento(argv.ws_uri, function(error, _kurentoClient) {
        if (error) {
            console.log("Could not find media server at address " + argv.ws_uri);
            return callback("Could not find media server at address" + argv.ws_uri
                    + ". Exiting with error " + error);
        }

        kurentoClient = _kurentoClient;
        callback(null, kurentoClient);
    });
}

function startPresenter(sessionId, ws, sdpOffer, callback) {
	clearCandidatesQueue(sessionId);

	if (presenter !== null) {
		stop(sessionId);
		return callback("Another user is currently acting as presenter. Try again later ...");
	}

	presenter = {
		id : sessionId,
		pipeline : null,
		webRtcEndpoint : null,
		resolution : null,
		clientRttMs : null
	}

	getKurentoClient(function(error, kurentoClient) {
		if (error) {
			stop(sessionId);
			return callback(error);
		}

		if (presenter === null) {
			stop(sessionId);
			return callback(noPresenterMessage);
		}

		kurentoClient.create('MediaPipeline', function(error, pipeline) {
			if (error) {
				stop(sessionId);
				return callback(error);
			}

			if (presenter === null) {
				stop(sessionId);
				return callback(noPresenterMessage);
			}

			presenter.pipeline = pipeline;
			pipeline.create('WebRtcEndpoint', function(error, webRtcEndpoint) {
				if (error) {
					stop(sessionId);
					return callback(error);
				}

				if (presenter === null) {
					stop(sessionId);
					return callback(noPresenterMessage);
				}

				presenter.webRtcEndpoint = webRtcEndpoint;

                webRtcEndpoint.setMaxVideoRecvBandwidth(MAX_VIDEO_BANDWIDTH_KBPS);
                webRtcEndpoint.setMinVideoRecvBandwidth(MIN_VIDEO_BANDWIDTH_KBPS);

                if (candidatesQueue[sessionId]) {
                    while(candidatesQueue[sessionId].length) {
                        var candidate = candidatesQueue[sessionId].shift();
                        webRtcEndpoint.addIceCandidate(candidate);
                    }
                }

                webRtcEndpoint.on('IceCandidateFound', function(event) {
                    var candidate = kurento.getComplexType('IceCandidate')(event.candidate);
                    ws.send(JSON.stringify({
                        id : 'iceCandidate',
                        candidate : candidate
                    }));
                });

				webRtcEndpoint.processOffer(sdpOffer, function(error, sdpAnswer) {
					if (error) {
						stop(sessionId);
						return callback(error);
					}

					if (presenter === null) {
						stop(sessionId);
						return callback(noPresenterMessage);
					}

					callback(null, sdpAnswer);
				});

                webRtcEndpoint.gatherCandidates(function(error) {
                    if (error) {
                        stop(sessionId);
                        return callback(error);
                    }
                });
            });
        });
	});
}

function startViewer(sessionId, ws, sdpOffer, callback) {
	clearCandidatesQueue(sessionId);

	if (presenter === null) {
		stop(sessionId);
		return callback(noPresenterMessage);
	}

	presenter.pipeline.create('WebRtcEndpoint', function(error, webRtcEndpoint) {
		if (error) {
			stop(sessionId);
			return callback(error);
		}
		viewers[sessionId] = {
			"webRtcEndpoint" : webRtcEndpoint,
			"ws" : ws,
			"resolution" : null,
			"clientJitterMs" : null
		}

		webRtcEndpoint.setMaxVideoSendBandwidth(MAX_VIDEO_BANDWIDTH_KBPS);
		webRtcEndpoint.setMinVideoSendBandwidth(MIN_VIDEO_BANDWIDTH_KBPS);

		if (presenter === null) {
			stop(sessionId);
			return callback(noPresenterMessage);
		}

		if (candidatesQueue[sessionId]) {
			while(candidatesQueue[sessionId].length) {
				var candidate = candidatesQueue[sessionId].shift();
				webRtcEndpoint.addIceCandidate(candidate);
			}
		}

        webRtcEndpoint.on('IceCandidateFound', function(event) {
            var candidate = kurento.getComplexType('IceCandidate')(event.candidate);
            ws.send(JSON.stringify({
                id : 'iceCandidate',
                candidate : candidate
            }));
        });

		webRtcEndpoint.processOffer(sdpOffer, function(error, sdpAnswer) {
			if (error) {
				stop(sessionId);
				return callback(error);
			}
			if (presenter === null) {
				stop(sessionId);
				return callback(noPresenterMessage);
			}

			presenter.webRtcEndpoint.connect(webRtcEndpoint, function(error) {
				if (error) {
					stop(sessionId);
					return callback(error);
				}
				if (presenter === null) {
					stop(sessionId);
					return callback(noPresenterMessage);
				}

				callback(null, sdpAnswer);
		        webRtcEndpoint.gatherCandidates(function(error) {
		            if (error) {
			            stop(sessionId);
			            return callback(error);
		            }
		        });
		    });
	    });
	});
}

function clearCandidatesQueue(sessionId) {
	if (candidatesQueue[sessionId]) {
		delete candidatesQueue[sessionId];
	}
}

function stop(sessionId) {
	if (presenter !== null && presenter.id == sessionId) {
		for (var i in viewers) {
			var viewer = viewers[i];
			if (viewer.ws) {
				viewer.ws.send(JSON.stringify({
					id : 'stopCommunication'
				}));
			}
			delete lastByteCounts['Viewer ' + i];
		}
		presenter.pipeline.release();
		presenter = null;
		viewers = [];
		delete lastByteCounts['Presenter'];

	} else if (viewers[sessionId]) {
		viewers[sessionId].webRtcEndpoint.release();
		delete viewers[sessionId];
		delete lastByteCounts['Viewer ' + sessionId];
	}

	clearCandidatesQueue(sessionId);

	if (viewers.length < 1 && !presenter) {
        console.log('Closing kurento client');
        kurentoClient.close();
        kurentoClient = null;
    }
}

// This KMS build only ever reports StatsType 'inboundrtp' and 'outboundrtp'
// for WebRTC endpoints ('track' and 'candidatepair' reports, which would carry
// resolution and ICE-level RTT/throughput, are never generated - see
// BaseRtpEndpointImpl.cpp). So:
//  - The presenter's endpoint only *receives* media -> 'inboundrtp': jitter,
//    packetsLost, bytesReceived. No RTT (a pure receiver never computes it).
//  - Each viewer's endpoint only *sends* media -> 'outboundrtp': packetsLost,
//    bytesSent, roundTripTime. No jitter (that's the receiving browser's job).
// Throughput is not exposed directly either, so it's derived here from the
// byte counters between two consecutive polls.
function computeThroughputKbps(key, bytes) {
    var now = Date.now();
    var previous = lastByteCounts[key];
    lastByteCounts[key] = { bytes : bytes, time : now };

    if (!previous) {
        return null;
    }

    var deltaSeconds = (now - previous.time) / 1000;
    if (deltaSeconds <= 0) {
        return null;
    }

    var deltaBits = (bytes - previous.bytes) * 8;
    return (deltaBits / deltaSeconds / 1000).toFixed(2);
}

// `extra` fills the gaps the KMS-side report structurally can't have:
// clientRttMs comes from the presenter's own browser (via its
// 'remote-inbound-rtp' report, fed by the RTCP Receiver Reports the KMS sends
// back), clientJitterMs comes from each viewer's own browser (via its
// 'inbound-rtp' report, since jitter is computed by whoever receives media).
function logWebRtcStats(label, webRtcEndpoint, extra) {
    extra = extra || {};

    webRtcEndpoint.getStats('VIDEO', function(error, stats) {
        if (error) {
            console.error('[Stats][' + label + '] Error getting stats: ' + error);
            return;
        }

        var jitterMs = null;
        var jitterSource = 'KMS';
        var packetsLost = null;
        var rttMs = null;
        var rttSource = 'KMS';
        var throughputKbps = null;

        for (var id in stats) {
            var report = stats[id];

            switch (report.type) {
            case 'inboundrtp':
                jitterMs = (report.jitter * 1000).toFixed(2);
                packetsLost = report.packetsLost;
                throughputKbps = computeThroughputKbps(label, report.bytesReceived);
                break;

            case 'outboundrtp':
                packetsLost = report.packetsLost;
                rttMs = (report.roundTripTime * 1000).toFixed(2);
                throughputKbps = computeThroughputKbps(label, report.bytesSent);
                break;
            }
        }

        if (jitterMs === null && extra.clientJitterMs != null) {
            jitterMs = extra.clientJitterMs;
            jitterSource = 'navegador';
        }

        if (rttMs === null && extra.clientRttMs != null) {
            rttMs = extra.clientRttMs;
            rttSource = 'navegador';
        }

        console.log('[Stats][' + label + '] '
            + 'Resolution: ' + (extra.resolution || 'N/A') + ' | '
            + 'Jitter: ' + (jitterMs !== null ? jitterMs + ' ms (' + jitterSource + ')' : 'N/A') + ' | '
            + 'Packets lost: ' + (packetsLost !== null ? packetsLost : 'N/A') + ' | '
            + 'RTT: ' + (rttMs !== null ? rttMs + ' ms (' + rttSource + ')' : 'N/A') + ' | '
            + 'Throughput: ' + (throughputKbps !== null ? throughputKbps + ' kbps' : 'N/A'));
    });
}

// Periodically logs stats for the presenter and every connected viewer.
function logAllStats() {
    if (presenter && presenter.webRtcEndpoint) {
        logWebRtcStats('Presenter', presenter.webRtcEndpoint, {
            resolution : presenter.resolution,
            clientRttMs : presenter.clientRttMs
        });
    }

    for (var sessionId in viewers) {
        var viewer = viewers[sessionId];
        if (viewer && viewer.webRtcEndpoint) {
            logWebRtcStats('Viewer ' + sessionId, viewer.webRtcEndpoint, {
                resolution : viewer.resolution || presenter.resolution,
                clientJitterMs : viewer.clientJitterMs
            });
        }
    }
}

setInterval(logAllStats, STATS_INTERVAL_MS);

function onReportClientStats(sessionId, message) {
    var resolution = (message.width && message.height) ? (message.width + 'x' + message.height) : null;

    if (message.role === 'presenter' && presenter && presenter.id === sessionId) {
        if (message.rttMs != null) presenter.clientRttMs = message.rttMs;
        if (resolution) presenter.resolution = resolution;
    } else if (message.role === 'viewer' && viewers[sessionId]) {
        if (message.jitterMs != null) viewers[sessionId].clientJitterMs = message.jitterMs;
        if (resolution) viewers[sessionId].resolution = resolution;
    }
}

function onIceCandidate(sessionId, _candidate) {
    var candidate = kurento.getComplexType('IceCandidate')(_candidate);

    if (presenter && presenter.id === sessionId && presenter.webRtcEndpoint) {
        console.info('Sending presenter candidate');
        presenter.webRtcEndpoint.addIceCandidate(candidate);
    }
    else if (viewers[sessionId] && viewers[sessionId].webRtcEndpoint) {
        console.info('Sending viewer candidate');
        viewers[sessionId].webRtcEndpoint.addIceCandidate(candidate);
    }
    else {
        console.info('Queueing candidate');
        if (!candidatesQueue[sessionId]) {
            candidatesQueue[sessionId] = [];
        }
        candidatesQueue[sessionId].push(candidate);
    }
}

app.use(express.static(path.join(__dirname, 'static')));
