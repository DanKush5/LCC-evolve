# 01 - Network (all three PCs, once)

**Your internet keeps working exactly as before.** Each desktop plugs into the router like any normal PC, and the same
Ethernet cable carries regular internet plus the fleet traffic, which is a little local traffic between your own PCs.
Nothing here gives a PC a manual IP, changes DNS, or takes over a connection:
- the router hands every PC the **same automatic address** each time (a "DHCP reservation");
- "Private" only tells Windows which firewall rules apply at home.

**No cable between the PCs, and no manual "connecting".** If all PCs are plugged into (or on the Wi-Fi of) the same
router, they can already reach each other. The router links them just as it links them to the internet. The only
"connection" setup is software, done in later files:
- the orchestrator's settings list each desktop's IP;
- all PCs share one key file;
- a firewall rule on each desktop lets the orchestrator in.

## Step 1: Plug the desktops in by cable

1. Connect each desktop's Ethernet port to the router, or to a switch connected to the router.
2. Wi-Fi on the desktops can stay off; the cable gives them internet.
   - Wake-on-LAN (waking a sleeping PC over the network) only works reliably over a cable.
   - The RTX 5070 PC already uses its "Ethernet" adapter (Realtek 2.5GbE), and its Wi-Fi is disconnected. Good.
3. The laptop may stay on Wi-Fi, as long as it is on the same home network (same router).

## Step 2: Find each PC's current IP and MAC address

On **each** PC, in PowerShell:
```powershell
Get-NetAdapter -Physical | Where-Object Status -eq Up | Format-Table Name, MacAddress, LinkSpeed
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.PrefixOrigin -eq 'Dhcp' } | Format-Table InterfaceAlias, IPAddress
```
- Write each desktop's **Ethernet MAC address** (looks like `A1-B2-C3-D4-E5-F6`) into the worksheet.
- Note the current IP of each PC (looks like `192.168.1.37`). You need it in step 3.

## Step 3: Reserve a fixed IP for each PC in the router

Every router menu is different, but it always works the same way:
1. On any PC, open a browser and go to the router's address. Usually it is the "Default Gateway" shown by:
   ```powershell
   Get-NetIPConfiguration | Format-List InterfaceAlias, IPv4DefaultGateway
   ```
   (Often `http://192.168.1.1` or `http://192.168.0.1`.) Log in; the password is often on a sticker on the router.
2. Find the setting called **"DHCP reservation"**, "Address reservation", "Static lease", "Fixed IP" or "IP & MAC
   binding". It is usually under LAN, DHCP or Network settings.
3. Add one entry per PC: the PC's **MAC** from step 2 + the IP it should always get. Simplest: keep the IP it has now.
   - Laptop: use the MAC of the adapter it actually uses (Wi-Fi or Ethernet).
4. Save. Restart each PC (or unplug and replug its cable). Then check with the `Get-NetIPAddress` command from step 2
   that each PC got its reserved IP.
5. Write the three IPs into the worksheet.

Do **not** type a manual IP into Windows' adapter settings. A reservation keeps DNS and the gateway automatic, so
internet works as before.

## Step 4: Set each PC's home network to "Private"

The firewall rule in later steps only applies to Private networks, and the RTX 5070 PC's Ethernet is currently
**Public**.

In **Admin PowerShell** on each desktop (and the laptop):
```powershell
Get-NetConnectionProfile | Format-Table InterfaceAlias, Name, NetworkCategory
Set-NetConnectionProfile -InterfaceAlias Ethernet -NetworkCategory Private
Get-NetConnectionProfile | Format-Table InterfaceAlias, NetworkCategory
```
- If the adapter has another name in the first table (e.g. `Ethernet 2`, or `Wi-Fi` on the laptop), use that name
  after `-InterfaceAlias`.
- The last command must show `Private`.
- Only do this for your **home** network. Public Wi-Fi elsewhere stays Public.

## Step 5 (optional): Tailscale, for checking on things from your phone

Only needed if you want to reach the laptop when you are away from home. The PCs talk to each other over the home
network either way.
1. On the laptop and your phone: install Tailscale from https://tailscale.com/download and sign in with the same
   account on both.
2. Never forward any port (8090 or other) on your router.

**Done when:** every PC has its reserved IP (worksheet filled), internet works on all of them, and the network shows
`Private`.
