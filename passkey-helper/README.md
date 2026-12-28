# chipper-passkey

Lets Chipper Browser use passkeys on a phone: it makes the QR code, finds the phone over Bluetooth and
talks to it through the phone maker's tunnel server (FIDO hybrid transport). The browser starts one
process per request (`src/main/passkeys.ts`). macOS only for now.

It takes one line of JSON on stdin and writes one event per line to stdout. Closing stdin cancels.
Requests end after 2 minutes.

```
-> {"v":1,"origin":"https://example.com","ceremony":{"type":"get", ...}}
<- {"event":"qr","site":"example.com","size":33,"modules":"<base64 bits, row by row>"}
<- {"event":"connecting"}
<- {"event":"approve"}
<- {"event":"done","response":{...}}
<- {"event":"failed","error":"NotAllowedError","reason":"timeout"}
```

`ceremony` and `response` are what `src/preload/preload.ts` sends and takes. The QR code holds a one-time
secret: don't log it.

- `npm run helper:build` builds it, and lists the licences of what is linked in. `npm run package` does too.
- `npm run helper:test` needs neither a phone nor Bluetooth.
- `public_suffix_list.dat` is built in. To update it, replace it with
  <https://publicsuffix.org/list/public_suffix_list.dat> and run the tests.

## Where it comes from

The passkey helper of [quill](https://github.com/matijazezelj/quill) (commit a59c950, MIT, see `LICENSE`),
changed for Chipper: its name, the size of a challenge, macOS only. `vendor/pxp` is
[pxp](https://github.com/linux-credentials/libwebauthn) 0.1.0 (LGPL-2.1-or-later, see `vendor/pxp/COPYING`)
with `vendor/pxp.patch`. Anyone can change it and build the program again with the command above. The
Public Suffix List is under the MPL 2.0.
