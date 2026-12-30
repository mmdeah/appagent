"""Genera el PDF de cotización, cuenta de cobro o reporte de inspección.
Recibe JSON por stdin (lo arma backend/agent.js) y escribe el PDF en stdout."""
import base64
import io
import json
import sys
from datetime import datetime, timedelta, timezone
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

AZUL = colors.HexColor("#2563eb")
GRIS = colors.HexColor("#64748b")
LINEA = colors.HexColor("#e2e8f0")
FONDO = colors.HexColor("#f8fafc")
ANCHO = letter[0] - 30 * mm

BASE = ParagraphStyle("base", fontName="Helvetica", fontSize=9, leading=12)
CHICO = ParagraphStyle("chico", parent=BASE, fontSize=8, leading=10, textColor=GRIS)
TITULO = ParagraphStyle("titulo", parent=BASE, fontName="Helvetica-Bold", fontSize=18, leading=22, textColor=AZUL)
SECCION = ParagraphStyle("seccion", parent=BASE, fontName="Helvetica-Bold", fontSize=9, textColor=AZUL, spaceBefore=10, spaceAfter=5, keepWithNext=1)
DERECHA = ParagraphStyle("derecha", parent=BASE, alignment=2)

AVISO = ("<b>Nota importante:</b> lo reportado corresponde únicamente a lo observado en el estado visible del vehículo "
         "al momento de la revisión. Pueden existir desgastes, fallas o daños ocultos no detectables sin desarme completo, "
         "que se identificarán solo al momento de intervenir el vehículo o posterior.")


def p(texto, estilo=BASE):
    return Paragraph(escape(str(texto if texto is not None else "")).replace("\n", "<br/>"), estilo)


def pesos(valor):
    n = round(float(valor or 0), 2)
    t = f"{n:,.0f}" if n == int(n) else f"{n:,.2f}"
    return "$" + t.translate(str.maketrans(",.", ".,"))


def tabla(filas, anchos, extra=None, encabezado=True):
    t = Table(filas, colWidths=anchos, repeatRows=1 if encabezado else 0)
    t.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LINEBELOW", (0, 0), (-1, -1), 0.4, LINEA),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ] + ([("LINEBELOW", (0, 0), (-1, 0), 1.2, AZUL)] if encabezado else []) + (extra or [])))
    return t


def caja(contenido):
    t = Table([[contenido]], colWidths=[ANCHO])
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), FONDO), ("BOX", (0, 0), (-1, -1), 0.6, LINEA)]))
    return t


def datos_orden(o):
    izquierda = [("Cliente", o.get("cliente")), ("CC / NIT", o.get("documento")), ("Teléfono", o.get("telefono")), ("Correo", o.get("correo"))]
    derecha = [("Placa", o.get("placa")), ("Vehículo", f"{o.get('marca', '')} {o.get('modelo', '')}"), ("Año", o.get("anio")), ("Kilometraje", o.get("kilometraje"))]
    filas = [[p(a, CHICO), p(b or "N/A"), p(c, CHICO), p(d or "N/A")] for (a, b), (c, d) in zip(izquierda, derecha)]
    return tabla(filas, [ANCHO * 0.13, ANCHO * 0.42, ANCHO * 0.13, ANCHO * 0.32], encabezado=False)


def cotizacion(d):
    historia = []
    cabeza = [p(x, CHICO) for x in ("#", "DESCRIPCIÓN", "CANT.", "PRECIO UNIT.", "IVA", "TOTAL")]
    filas, extra, n = [cabeza], [], 1
    for grupo in d["grupos"]:
        if grupo["nombre"]:
            fila = len(filas)
            filas.append([Paragraph(f"<b>{escape(grupo['nombre'])}</b>"
                                    f" — subtotal {pesos(grupo['total'])}", BASE), "", "", "", "", ""])
            extra += [("SPAN", (0, fila), (-1, fila)), ("BACKGROUND", (0, fila), (-1, fila), FONDO)]
        for it in grupo["items"]:
            linea = it["precio"] * it["cantidad"]
            iva = linea * 0.19 if it["aplicaIva"] else 0
            cantidad = int(it["cantidad"]) if float(it["cantidad"]).is_integer() else it["cantidad"]
            filas.append([p(n), p(it["descripcion"]), p(cantidad, DERECHA), p(pesos(it["precio"]), DERECHA),
                          p(pesos(iva) if iva else "—", DERECHA), p(pesos(linea + iva), DERECHA)])
            n += 1
    historia.append(tabla(filas, [ANCHO * w for w in (0.05, 0.43, 0.08, 0.16, 0.12, 0.16)], extra))
    t = d["totales"]
    resumen = Table([["Subtotal", pesos(t["subtotal"])], ["IVA (19%)", pesos(t["iva"])], ["TOTAL", pesos(t["total"])]],
                    colWidths=[35 * mm, 40 * mm], hAlign="RIGHT")
    resumen.setStyle(TableStyle([("ALIGN", (1, 0), (1, -1), "RIGHT"), ("FONTNAME", (0, 2), (-1, 2), "Helvetica-Bold"),
                                 ("FONTSIZE", (0, 2), (-1, 2), 13), ("LINEABOVE", (0, 2), (-1, 2), 1, LINEA),
                                 ("TOPPADDING", (0, 2), (-1, 2), 7)]))
    return historia + [Spacer(1, 10), resumen]


def reporte(d):
    r = d["reporte"]
    filas = [[p(x, CHICO) for x in ("#", "DESCRIPCIÓN / SISTEMA", "ESTADO", "REPUESTO", "REPARACIÓN")]]
    for i, it in enumerate(r["items"], 1):
        texto = f"<b>{escape(str(it['item']))}</b><br/><font size=7 color='#64748b'>{escape(str(it.get('category', '')))}</font>"
        if it.get("desgaste"):
            texto += f"<br/><font size=7 color='#92400e'><b>DESGASTE: {escape(it['desgaste'].upper())}</b></font>"
        no_aplica = it["state"] in ("Necesario", "Realizar")
        color = {"Bueno": "#166534", "Malo": "#991b1b"}.get(it["state"], "#854d0e")
        filas.append([p(i), Paragraph(texto, BASE), Paragraph(f"<font color='{color}'><b>{escape(it['state'])}</b></font>", BASE),
                      p("" if no_aplica else ("SI" if it["repuesto"] else "NO")),
                      p("" if no_aplica else ("SI" if it["reparacion"] else "NO"))])
    historia = [Paragraph("RESULTADOS DE LA REVISIÓN", SECCION), tabla(filas, [ANCHO * w for w in (0.05, 0.52, 0.17, 0.12, 0.14)])]
    if r.get("codigos"):
        historia.append(Paragraph("CÓDIGOS DE AVERÍA (ESCÁNER)", SECCION))
        historia.append(tabla([[p("CÓDIGO", CHICO), p("DESCRIPCIÓN", CHICO)]] +
                              [[p(f"{c.get('prefix', '')}{c.get('code', '')}"), p(c.get("description") or "—")] for c in r["codigos"]],
                              [ANCHO * 0.2, ANCHO * 0.8]))
    return historia


def imagen(foto, ancho_max, alto_max):
    datos = base64.b64decode(foto["src"].split(",", 1)[1])
    w, h = ImageReader(io.BytesIO(datos)).getSize()
    escala = min(ancho_max / w, alto_max / h)
    return Image(io.BytesIO(datos), width=w * escala, height=h * escala)


def galeria(fotos):
    escaner, celdas = [], []
    for foto in fotos:
        try:
            if foto.get("tipo") == "escaner":
                escaner.append(imagen(foto, ANCHO, 150 * mm))
            else:
                celdas.append([imagen(foto, ANCHO / 2 - 8, 70 * mm), p(foto.get("descripcion"), CHICO)])
        except Exception:  # una foto dañada no debe impedir el documento
            continue
    historia = []
    if escaner:
        historia.append(Paragraph("ESCÁNER — CÓDIGOS DE AVERÍA", SECCION))
        historia += escaner
    if celdas:
        historia.append(Paragraph("FOTOS DE LA ORDEN", SECCION))
        filas = [celdas[i:i + 2] for i in range(0, len(celdas), 2)]
        if len(filas[-1]) == 1:
            filas[-1].append("")
        t = Table(filas, colWidths=[ANCHO / 2] * 2)
        t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("BOTTOMPADDING", (0, 0), (-1, -1), 8)]))
        historia.append(t)
    return historia


def main():
    d = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    o = d["orden"]
    titulo = {"cotizacion": "COTIZACIÓN", "cuenta_cobro": "CUENTA DE COBRO", "reporte": "REPORTE DE INSPECCIÓN"}[d["tipo"]]
    hoy = datetime.now(timezone(timedelta(hours=-5))).strftime("%d/%m/%Y")
    historia = [Paragraph(titulo, TITULO), p(f"Orden {o.get('id')}  ·  Emitido {hoy}  ·  Estado: {o.get('estado')}", CHICO),
                Spacer(1, 8), datos_orden(o), Spacer(1, 8)]
    if d.get("reprobar"):
        historia.append(caja(Paragraph("<b>Observación técnica:</b> esto es lo primero que se debe corregir en el vehículo. "
                                       "Una vez corregido, se vuelve a verificar el correcto funcionamiento. Pueden salir "
                                       "adicionales después de esta reparación.", BASE)))
    if d.get("observacion"):
        historia += [Paragraph("OBSERVACIÓN GENERAL", SECCION), caja(p(d["observacion"]))]
    if d["tipo"] == "reporte":
        historia += reporte(d) + galeria(d.get("fotos") or [])
    else:
        if d.get("notaOrden"):
            historia += [Spacer(1, 6), caja(Paragraph(f"<b>Orden de reparación sugerido.</b> {escape(d['notaOrden'])}", BASE))]
        historia += [Paragraph("SERVICIOS COTIZADOS", SECCION)] + cotizacion(d)
    for etiqueta, valor in (("NOTAS Y GARANTÍA", o.get("notasEntrega") if d["tipo"] != "reporte" else ""),
                            ("SERVICIOS SOLICITADOS", o.get("servicios")), ("NOTAS DE RECEPCIÓN", o.get("notas"))):
        if valor:
            historia += [Paragraph(etiqueta, SECCION), p(valor)]
    historia += [Spacer(1, 12), caja(Paragraph(AVISO, CHICO))]

    salida = io.BytesIO()
    SimpleDocTemplate(salida, pagesize=letter, leftMargin=15 * mm, rightMargin=15 * mm, topMargin=14 * mm,
                      bottomMargin=14 * mm, title=f"{titulo} {o.get('placa', '')}").build(historia)
    sys.stdout.buffer.write(salida.getvalue())


if __name__ == "__main__":
    main()
