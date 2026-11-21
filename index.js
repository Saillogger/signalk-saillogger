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
const { PLUGIN_ID, PLUGIN_NAME } = require('./lib/constants');

module.exports = function saillogger(app) {
  let runtime = null;

  const plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: 'Automatic logbook and remote monitoring with Saillogger',

    // The option names are those of earlier versions, so an upgrade keeps them.
    schema: {
      type: 'object',
      required: ['uuid'],
      properties: {
        uuid: {
          type: 'string',
          title: 'Collector ID',
          description: 'From saillogger.com: Settings › Boat, in the Identity card. Keep it private: it lets whoever holds it report as your boat.',
        },
        source: {
          type: 'string',
          title: 'GPS source (optional)',
          description: 'The Signal K source of navigation.position to log, for example "can0.3". Leave empty to follow the best receiver.',
        },
      },
    },

    start(options) {
      if (runtime) runtime.stop();
      runtime = new Runtime(app, options);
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
