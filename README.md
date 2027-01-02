# Saillogger

Saillogger is a feature-rich, fully automated, and maintenance-free marine logbook and monitoring solution built by boaters for boaters. This Signal K plugin sends your boat's track, readings and nearby AIS targets to [Saillogger](https://saillogger.com/), for the automatic logbook, remote monitoring and alerts.

The plugin also watches your anchor, and raises the alarm if the boat drags. Two separate apps can control it:

- **Anchor Alarm by Saillogger** (the Anchor Alarm App), for iPhone and Android, both in beta. We recommend this one: it is made for setting the anchor alarm quickly and for getting it on your phone. It works on its own, it is free, and it needs no subscription. See [its guide](https://saillogger.com/docs/anchor-alarm-app/).
- **The Saillogger app**, at [saillogger.com/app](https://saillogger.com/app/).

See [announcements](https://community.saillogger.com/category/5/announcements-and-new-features) for release history.

## Get started

1. Create an account on [Saillogger.com](https://saillogger.com/).
2. Install this plugin from the Signal K app store. It collects your boat's data, and sends it to Saillogger, only once it is paired with your boat.
3. Pair it with your boat, in either of two ways:
   - from the **Anchor Alarm by Saillogger** app, on a phone connected to the boat's network ([below](#pairing));
   - or copy your boat's **Collector ID** from **Settings › Boat** on saillogger.com, in the **Identity** card, and paste it into the plugin's configuration.

The plugin's status line in the Signal K admin says whether it is paired and what it is doing. Keep the Collector ID private: whoever holds it can report as your boat. Only one device should report a boat at a time, or its trips are logged twice.

## Pairing

- The Anchor Alarm App pairs the plugin with your boat over the boat's network.
- Until it is paired, the plugin contacts Saillogger only while a pairing is under way.
- Once paired, it stays paired across restarts and upgrades.
- While it is paired, the plugin's configuration shows the boat's Collector ID, also when you paired it from the Anchor Alarm App.
- Paired, the plugin has a device key of its own, made when it is paired and kept with its pairing: the Anchor Alarm App trusts the plugin by it. The plugin registers it with Saillogger.
- When the Anchor Alarm App asks you to, pair the plugin again from it: the plugin keeps its pairing and its device key, and only for the boat it is paired with. To move it to another boat, unpair it first.
- If you paired it with a Collector ID, you can enter another one in its place: the plugin reports as that boat from then on, and sends it the samples and DSC calls not sent yet. Paired from the Anchor Alarm App, the plugin does not use another ID, and its status line says so.
- If Saillogger ends the pairing, the plugin deletes it, its device key, the data it kept for the boat and the Collector ID in its configuration, and can be paired again from the Anchor Alarm App.
- To unpair it yourself, tick **Unpair from Saillogger** in the plugin's configuration and save; emptying the Collector ID field does not unpair it. The plugin deletes its pairing, its device key, the data it kept for the boat and the Collector ID in its configuration, and can be paired again. Your boat on saillogger.com is not affected. The plugin clears the box once done; if it still shows ticked, reload the page before you save the configuration again.

## Local API

The plugin answers the Anchor Alarm App on port **27853**, in plain HTTP, on the device's private network addresses only, and refuses web browsers. It announces itself on the boat's network with Bonjour (mDNS), so the Anchor Alarm App finds it; where it cannot, its status line says so until it is paired.

While it is paired, the Anchor Alarm App opens sessions with the plugin on its watch port, **3858**, over TLS 1.3 with the plugin's device key, on the same addresses and only from the boat's network. If another program holds that port, the plugin takes another, and tells the Anchor Alarm App which. Only the phones Saillogger lists for the boat can open a session. A firewall on the device must let both ports in from the boat's network.

If the Anchor Alarm App cannot connect, turn on the plugin's debug log in Signal K's **Plugin Config**: **Server Logs** then says which phone tried, and why it got no session.

While it is paired, the plugin also keeps the boat's track of the last 24 hours in memory, a position every 10 seconds at most, and sends it to the Anchor Alarm App when it connects, and to a phone or a browser that starts looking from ashore ([below](#live-view-ashore)), so that it can show where the boat has been. Unpairing or a restart forgets it.

It also keeps in memory where the boats its AIS receiver hears within a kilometre have been over the last 24 hours, a position of each every 5 minutes at most, and how far each has been from yours over the last 6 hours, and forgets a boat it has not heard for an hour. It sends those within 300 metres, the nearest 30 at most, to the Anchor Alarm App, when it connects and every 30 seconds, and to the phones and browsers looking from ashore ([below](#live-view-ashore)), so that it can show the boats around yours, their length and beam, where each has lain at anchor, and how close each has come in each 10 minutes of the last 6 hours. Unpairing or a restart forgets them.

It also sends the Anchor Alarm App the boat's heading, so that it can show which way the boat is pointing, and the true wind: its speed and the direction it comes from, each averaged over the last 10 seconds so that they hold steady, the strongest gust of the last hour, which the plugin keeps in memory only, and how long ago Signal K last gave a value of the wind. It sends the depth too, below the keel and below the transducer, whichever Signal K has. Where Signal K has a magnetic heading but no magnetic variation, the plugin makes the heading true with NOAA's World Magnetic Model (WMM2025) at the boat's position.

## Live view ashore

While it is paired and Saillogger gives it a relay, the plugin keeps a connection open to Saillogger's relay, over a secure WebSocket, whether an anchor is watched or not. Through it, the Anchor Alarm App and the Saillogger app in a browser show the boat live from ashore:

- While a phone or a browser looks at the boat from ashore, the plugin sends it what the Anchor Alarm App gets aboard: the anchor watch's state every 5 seconds, and at once after a command, and the alarms as they happen.
- One that starts looking also gets the boat's track of the last 24 hours, a position a minute, and the boats nearby with where each has lain at anchor. The boats nearby are sent again every 3 minutes, not every 30 seconds as aboard, to use less of the boat's internet.
- It sends no state while its anchor watch has not checked the boat for 45 seconds.
- While no phone or browser looks, the plugin sends only its answers to commands, and to the relay's checks that the connection is alive.

From ashore, the plugin takes the same commands as aboard: the Anchor Alarm App and the Saillogger app in a browser can drop, move and weigh the anchor, change the radius, the stereo's settings and whether the alarm goes to the NMEA 2000 displays, silence an alarm, test the stereo and the displays, and check whether Signal K gets NMEA 2000 data. A command comes over the relay, or through Saillogger, which passes it on in its answers to the plugin's telemetry, or both ways. The plugin runs each command once, whichever copy comes first, as it runs the same command aboard, and answers over the relay. It runs a command from ashore only when:

- a key Saillogger lists for the boat (a phone's, or a browser's signed in to the Saillogger app) signed it, for this installation;
- it has not expired, and expires at most 10 minutes ahead by the boat's clock.

Only a test of the phone's own alarm needs the phone aboard, as it sounds over the boat's network. A copy the plugin refuses does not stand in the way of the other. The plugin keeps on disk, with the other data it keeps for the boat, its answers to the commands it ran recently.

## Which GPS the anchor alarm uses

With one GPS there is nothing to set. With several, the anchor alarm follows:

- the **GPS source** in the plugin's configuration, if you entered one. The log uses no other. If you set source priorities in Signal K too, put the same GPS first there;
- without one, the GPS Signal K prefers, if you set source priorities for `navigation.position` there, and another when Signal K changes to it;
- without either, the first GPS that gives a good fix, and another once that one has given none for 5 seconds. One that does not say how good its fix is, as the GPS of many AIS transponders, comes after those that do.

When the GPS it follows gives no good fix for a minute, such as once the plotter is switched off, the anchor alarm uses any other that works, even one Signal K holds back, until that GPS is back. The "GPS lost" alarm sounds only when none is left that works. A GPS whose position has stood still for 10 minutes does not stand in for another, as it may be stuck.

If your GPS antennas are far apart, your boat seems to move when the anchor alarm changes to another, which can look like a drag. To avoid that, enter a GPS that stays on at anchor as the GPS source.

If one of your GPSs can be wrong or freeze, as an old plotter's can, enter a good one as the GPS source too: a position that stands still hides a drag.

## Anchor alarm on a Fusion stereo

The Anchor Alarm App can sound its alarm on a Fusion stereo. The plugin reaches the stereo over the boat's network:

- The stereo must be on the same network as the Signal K server, over Wi-Fi or a cable. A guest network that keeps devices apart will not do. If the server is on several networks, as a GX with both Wi-Fi and a cable can be, the plugin looks for the stereo on each of them.
- The stereo needs power, in standby at least. The plugin turns it on for the alarm, and puts it back as it was after. If the stereo does not answer then, the plugin puts it back once it answers again.
- The stereo does not need to be on NMEA 2000.
- The plugin finds the stereo on UDP ports 9630 and 9631, and controls it on TCP port 7931. It plays the alarm with UPnP, which finds the stereo's player on UDP port 1900, and the stereo fetches the sound from a port the plugin opens only while the alarm plays or is silenced.
- The plugin keeps the address where it last found each stereo, so that after a restart it reaches the stereo there, even one that has stopped answering on UDP, as happens on some networks. While no alarm sounds, a stereo that does not answer on UDP is checked on TCP port 7931 as the plugin starts and about once a minute, by a connection closed as soon as it opens. The stereo counts as missing only once it has answered neither way for about 3 minutes.
- When no stereo answers either way, the plugin also looks for the stereo's UPnP player, a minute after it starts or after the stereo stops answering, then every 15 minutes while none answers. An alarm that cannot reach the stereo looks for it this way too, about once a minute. A Fusion player gives its stereo's address, which the plugin takes once the stereo answers on TCP there.
- If none of the stereos the plugin has found answers either way for about 3 minutes while an anchor is watched, the Anchor Alarm App sounds a "Fusion stereo lost" alarm on the phones, as it does when the GPS is lost. It can be silenced for 5 minutes, and sounds again if the stereo is still lost. Once the stereo answers again, the alarm ends if it is silenced, or else as soon as someone silences it. Turning the stereo off in the Anchor Alarm App's settings ends it.
- The plugin tells the Anchor Alarm App how long ago it last heard from the stereo, and when the stereo last confirmed it played the alarm, for a test or a real alarm, at the volume set and in the zones chosen. It keeps that last confirmed play across restarts, for that stereo only, and forgets it when the stereo is turned on or off or its volume or zones are changed in the Anchor Alarm App's settings, or when the stereo does not confirm a test or an alarm.
- With several Fusion stereos on the network, the alarm sounds on the one with the lowest serial number.
- The alarm sounds in every zone of the stereo, unless some are chosen in the Anchor Alarm App's settings. The other zones are set to 0 while the alarm sounds, and every zone's volume is put back after. If the stereo is replaced, or none of the zones chosen can sound any more, the alarm sounds in every zone again. A zone that feeds an amplifier at a fixed level, with **Volume Control** off in the stereo's settings, cannot be turned down, so it sounds even if it is not chosen.
- The stereo tells its zones and their names only while it is on. The plugin asks for them as it starts and each time the stereo is turned on, over a connection that plays and changes nothing, and keeps them across restarts.
- While the alarm sounds, the stereo shows which alarm it is: "Anchor dragging", "GPS lost" or, if the stereo answers again while that alarm sounds, "Stereo lost".
- Muting the stereo or putting it in standby while the alarm plays on it silences the alarm for 5 minutes everywhere, as Silence in the Anchor Alarm App does. Turning the stereo down does not.
- During a silence, the stereo stays on with no sound and shows "Silenced until 10:53pm", in the time zone of the phones. A muted stereo is unmuted once it shows this, because its mute screen would cover it. Nothing is heard. If the stereo's player drops it, the plugin shows it again. If the stereo is muted, put in standby or switched to another source during the silence, it is left that way. It does not go back to music until the alarm is over. If the alarm sounds again, so does the stereo.

## Anchor alarm on NMEA 2000 displays

The anchor alarm also goes out on the boat's NMEA 2000 network. A display that supports standard NMEA 2000 alerts, such as a Victron GX, shows it, and most beep:

- Signal K needs an NMEA 2000 connection it can send on. While an alarm sounds, the plugin sends the alert (PGN 126983) and its text (PGN 126985) every second: "Anchor dragging", "GPS lost" or "Stereo lost".
- Not every display supports these alerts, and none tells the plugin whether it does. To find out, test them in the Anchor Alarm App and look at your displays: they show "Anchor Alarm test" for 10 seconds.
- Acknowledging the alarm on a display silences it for 5 minutes everywhere, as Silence in the Anchor Alarm App does. It does not end the anchor watch. If the alarm sounds again, it goes out to the displays again.
- It is on from the start. You can turn it off in the Anchor Alarm App's settings.
- Some gateways send only the PGNs on a list of their own. On an Actisense NGT-1, add 126983 and 126985 to it with Actisense's NMEA Reader. An iKonvert or a NavLink2 gets its list from Signal K each time that starts, without these two, so the alarm does not get through one yet.

## What it sends

- **Telemetry, once a minute** while a GPS position arrives: the position, the highest speed over ground and the strongest apparent wind of the minute, with its angle, the course and heading, engine hours while an engine runs, the anchor watch if an anchor alarm plugin keeps one, and every reading you chose under **Settings › Sensors** on saillogger.com. A reading that did not arrive is left out, never sent as zero.
- **The anchor watch**, while one is on: its state as the Anchor Alarm App gets it, with the anchor, the radius, the boat's position, the alarms and who silenced one (the crew member and the phone's name), the wind, the depth, and the state of the Fusion stereo, with the names of its zones, and of the NMEA 2000 displays. It goes with the telemetry, at least once a minute, and at once when the watch changes: when the anchor is dropped, moved or weighed, or its radius changed, and when an alarm sounds, is silenced, sounds again, clears or ends. Saillogger uses it to alert the crew's phones ashore and to raise an alarm if the boat goes quiet, and keeps only the latest while the watch is on. When the watch ends, the plugin tells Saillogger so.
- **Boat details**, hourly: the boat's name, MMSI, dimensions and type as Signal K knows them, the plugin version, the device it runs on and a serial number derived from its machine ID, and the list of readings the boat offers, so you can pick them on saillogger.com.
- **AIS targets**, every five minutes, if you turned that on in Saillogger: new position reports of the targets your receiver hears, with their names and details.
- **DSC calls** from your VHF radio, right away ([below](#dsc-calls)).
- **The live view**, while a phone or a browser looks at the boat from ashore ([above](#live-view-ashore)).

Every request names the installation, by an ID the plugin makes at random the first time it starts.

## Anchor-only boats

A boat set up in Saillogger as anchor-only is not logged: the plugin takes no samples. It still sends a keepalive every telemetry interval, the boat details without the list of readings, the AIS targets when Saillogger asks for them, and DSC calls. While an anchor watch is on, the keepalive carries the watch's state ([above](#what-it-sends)), at least once a minute. Saillogger keeps only the latest report.

## Offline and at sea

Every sample is written to disk before it is sent, so neither a lost connection nor a restart loses one. If the disk stops taking writes (a memory card gone read-only, a full disk), samples are kept in memory and still sent, and the status line says so; those kept in memory do not survive a restart. While offline, samples wait on the device, up to a quarter of the free disk space and at most 256 MB (months of logging), and the oldest give way first if that fills up. When the connection returns they are sent, oldest first.

The plugin logs by the system clock, unless that is more than a minute off the time Saillogger gives in its answers, which it then uses. Until Saillogger has answered, the GPS time Signal K publishes (`navigation.datetime`) stands in for it, so that a computer without a battery-backed clock that starts without internet does not log a passage at the wrong time.

## DSC calls

The plugin sends Saillogger every Digital Selective Calling (DSC) call it finds in Signal K's data, right away: distress alerts, relays and acknowledgements, urgency, safety and routine calls. It reads them from NMEA 0183 (`$--DSC`, with the `$--DSE` that refines a position) and from NMEA 2000 PGN 129808. Calls heard while the boat is offline are stored on disk, across restarts, and go out once the connection is back. They may take up to 1 MB, and the oldest give way first if that fills up.

The plugin only listens, so Signal K's own handling of DSC and any other DSC plugin keep working. On the radio's NMEA 0183 connection, leave **Send nmea0183 event for** at **All sentences**, as it is by default, or include `DSC,DSE` under **These sentences**. Over NMEA 2000, the caller's MMSI needs a Signal K server with canboatjs 4 or later, which decodes it correctly; with an older one, the plugin sends those calls without it.

## Upgrading from version 5

Your settings carry over, with the Collector ID: the plugin pairs itself with it. A plugin paired before it had a device key makes one, and registers it with Saillogger, on its own. Samples that version 5.1 or later had not sent yet are sent first. Versions before 5.1 kept waiting samples in a cache that the upgrade removes without sending them, so let an older version finish sending before you upgrade.

If you go back to version 5, it carries on with the same settings. Samples version 6 had not sent yet stay on the device, and are sent once you install version 6 again.

## Troubleshooting

- The status line in the plugin's configuration (**Apps & Plugins › Configuration** in Signal K, or **Server › Plugin Config** in older versions) says whether the plugin is paired and connected, how many samples are waiting, and what to do if Saillogger does not accept the Collector ID.
- The pairing is kept in `link.json`, in the plugin's data directory, with the device key; only the plugin's own user can read it. If that file cannot be read, the status line says so, and the plugin sends nothing until it can be read; it stays paired. If the device key cannot be saved there, the status line says so too: the plugin logs as before, but the Anchor Alarm App cannot connect to it.
- If the stereo does not sound the alarm, check that it has power and is on the same network as the Signal K server (see above). With debug logging on for `signalk-saillogger`, the Signal K server log names each stereo the plugin finds, with its address, says when one answers only on TCP or is found through its UPnP player, and when none has answered for about 3 minutes. It also logs each anchor alarm as it is raised, silenced, sounds again, clears or ends, and the GPS the anchor alarm uses each time that changes.
- If an NMEA 2000 display does not show the alarm, nor its test, it may not support NMEA 2000 alerts, or the gateway may not send them (see above). If a display restarts during the test, update its software, or turn the NMEA 2000 displays off in the Anchor Alarm App. With debug logging on, the log says when an alarm goes out on NMEA 2000, and when it is acknowledged on a display.
- While the boat has no GPS position, **Settings › Monitoring device** in the Anchor Alarm App checks whether Signal K gets NMEA 2000 data, and shows **How to connect NMEA 2000** if it gets none. A check listens for 3 seconds and sends nothing, and at most one check starts every 10 seconds.
- `GET /plugins/signalk-saillogger/status` on the Signal K server returns the plugin's state in detail (never the full Collector ID).
- For the full picture, enable debug logging for `signalk-saillogger` in the Signal K server log.
- [Support pages](https://saillogger.com/support/) and the [community forum](https://community.saillogger.com/).

## Development

The plugin has no dependencies beyond Node.js and Signal K. It logs on Node.js 14.17 or later; the Anchor Alarm App needs 16 or later, and the tests 20 or later.

```sh
npm test
```

## Learn more

- [Saillogger.com](https://saillogger.com/)
- [Demo account](https://saillogger.com/demo/)
- [Video tutorials and demos](https://youtube.com/@Saillogger)

We welcome feature requests and bug reports on our [community forum](https://community.saillogger.com).

Happy Saillogging!
