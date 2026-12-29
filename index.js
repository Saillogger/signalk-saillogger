/*
 * Copyright 2019-2023 Ilker Temir <ilker@ilkertemir.com>
 * Copyright 2023-2026 Saillogger LLC <info@saillogger.com>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

const { Runtime } = require('./lib/runtime');
const { listen } = require('./lib/anchor/nmea2000');
const { PLUGIN_ID, PLUGIN_NAME } = require('./lib/constants');
const { COLLECTOR_ID_OPTION } = require('./lib/pairing/option-import');
const { UNPAIR_OPTION } = require('./lib/pairing/unpair-option');

/**
 * @param {object} app             the Signal K server
 * @param {object} runtimeOptions  for tests: what Runtime takes besides the options
 */
module.exports = function saillogger(app, runtimeOptions) {
  listen(app); // before Signal K opens its NMEA 2000 connections
  let runtime = null;

  const plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: 'Automatic logbook and remote monitoring with Saillogger',

    // uuid and source are named as in earlier versions, so an upgrade keeps them.
    schema: {
      type: 'object',
      properties: {
        uuid: { ...COLLECTOR_ID_OPTION },
        source: {
          type: 'string',
          title: 'GPS source (optional)',
          description: 'The Signal K source of navigation.position for the log and the anchor alarm, for example "can0.3". '
            + 'While it gives no position, nothing is logged, and the anchor alarm uses another GPS. '
            + 'Leave empty with one GPS, or to follow the one Signal K prefers.',
        },
        unpair: { ...UNPAIR_OPTION },
      },
    },

    start(options) {
      if (runtime) runtime.stop();
      runtime = new Runtime(app, options, runtimeOptions);
      if (!runtime.start()) runtime = null;
    },

    stop() {
      const stopping = runtime;
      runtime = null;
      return stopping ? stopping.stop() : undefined;
    },

    registerWithRouter(router) {
      router.get('/status', (req, res) => {
        res.json(runtime ? runtime.snapshot() : { running: false });
      });
    },
  };

  return plugin;
};
