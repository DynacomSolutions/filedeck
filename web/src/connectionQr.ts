import qrcode from "qrcode-generator";
import { encodeConnection, type Connection } from "./connectionShare";

export function connectionQr(connection: Connection) {
  const qr = qrcode(0, "M");
  qr.addData(encodeConnection(connection));
  qr.make();
  return qr;
}
