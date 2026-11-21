# Saillogger

Saillogger is a feature-rich, fully automated, and maintenance-free marine logbook and monitoring solution built by boaters for boaters. This Signal K plugin sends your boat to [Saillogger](https://saillogger.com/): her track for the automatic logbook, the readings for remote monitoring and alerts, and the AIS targets around her.

See [announcements](https://community.saillogger.com/category/5/announcements-and-new-features) for release history.

## Get started

1. Create an account on [Saillogger.com](https://saillogger.com/).
2. Copy your boat's **Collector ID** from **Settings › Boat**, in the **Identity** card.
3. Install this plugin from the Signal K app store, open its configuration, paste the Collector ID and enable it.

The plugin's status line in the Signal K admin says what it is doing. Keep the Collector ID private: whoever holds it can report as your boat. Only one device should report a boat at a time, or her trips are logged twice.

## What it sends

- **Telemetry, once a minute** while a GPS position arrives: the position, the highest speed over ground and the strongest apparent wind of the minute, with its angle, the course and heading, engine hours while an engine runs, the anchor watch if an anchor alarm plugin keeps one, and every reading you chose under **Settings › Sensors** on saillogger.com. A reading that did not arrive is left out, never sent as zero.
- **Boat details**, hourly: her name, MMSI, dimensions and type as Signal K knows them, the plugin version, the device it runs on and a serial number derived from its machine ID, and the list of readings the boat offers, so you can pick them on saillogger.com.
- **AIS targets**, every five minutes, if you turned that on in Saillogger: new position reports of the targets your receiver hears, with their names and details.

## Offline and at sea

Every sample is written to disk before it is sent, so neither a lost connection nor a restart loses one. If the disk stops taking writes (a memory card gone read-only, a full disk), samples are kept in memory and still sent, and the status line says so; those kept in memory do not survive a restart. While offline, samples wait on the device, up to a tenth of the free disk space and at most 32 MB (weeks of logging), and the oldest give way first if that fills up. When the connection returns they are sent, oldest first.

On a computer without a battery-backed clock that starts without internet, the plugin uses the GPS time Signal K publishes (`navigation.datetime`) when the system clock is clearly wrong, so a passage is not logged at the wrong time.

## Upgrading from version 5

Your settings carry over, and samples that version 5.1 or later had not sent yet are sent first. Versions before 5.1 kept waiting samples in a cache that the upgrade removes without sending them, so let an older version finish sending before you upgrade.

## Troubleshooting

- The status line in **Server › Plugin Config** says whether the plugin is connected, how many samples are waiting, and what to do if Saillogger does not accept the Collector ID.
- `GET /plugins/signalk-saillogger/status` on the Signal K server returns the plugin's state in detail (never the full Collector ID).
- For the full picture, enable debug logging for `signalk-saillogger` in the Signal K server log.
- [Support pages](https://saillogger.com/support/) and the [community forum](https://community.saillogger.com/).

## Development

The plugin has no dependencies beyond Node.js (18 or later) and Signal K.

```sh
npm test
```

## Learn more

- [Saillogger.com](https://saillogger.com/)
- [Demo account](https://saillogger.com/demo/)
- [Video tutorials and demos](https://youtube.com/@Saillogger)

We welcome feature requests and bug reports on our [community forum](https://community.saillogger.com).

Happy Saillogging!
