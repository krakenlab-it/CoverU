# Conectar CoverU con WhatsApp usando Make (v1)

Make es solo el tubo de WhatsApp. Cada texto entrante se envía a CoverU y CoverU decide la respuesta.
El cerebro, los hilos, la deduplicación y el traspaso a un asesor viven en CoverU.

## Antes de empezar

- Una cuenta de Make con la app WhatsApp Business Cloud disponible.
- Un portafolio de empresa en Meta (Business Manager) con una cuenta de WhatsApp Business.
- El host de CoverU al que apuntarás: una URL de **Preview** de Vercel para pruebas, **Production** más adelante.
- `COVERU_API_KEY` ya configurada en ese entorno de Vercel (solo el nombre — pídesela a ingeniería; nunca pegues el valor en Make, en un documento ni en un chat).

## Paso 1 — Importar el blueprint

1. En Make, abre **Scenarios** → **Create a new scenario**.
2. Haz clic en el menú **⋯** (abajo en el lienzo) → **Import Blueprint**.
3. Sube `integrations/make/coveru-whatsapp-agent.blueprint.json` de este repositorio.

Quedan cuatro módulos en orden: **Watch Events** → **Set variable (BASE_URL)** → **HTTP Make a request** → **Send a Message**.
Las conexiones importadas muestran error hasta completar los pasos 2 y 3; es lo esperado.

## Paso 2 — Crear el keychain `COVERU_API_KEY`

Así la clave queda dentro de Make. No la pegues en un header ni en el JSON del escenario.

1. Haz clic en el módulo **HTTP — Make a request**.
2. **Authentication type**: `API key`.
3. Junto a **Credentials**, haz clic en **Add** para crear un keychain.
4. Completa:
   - **Name**: `COVERU_API_KEY`
   - **Key**: `Bearer ` seguido del valor (`Bearer <valor>`), porque CoverU espera `Authorization: Bearer <clave>`.
   - **API key placement**: `In the header`
   - **API key parameter name**: `Authorization`
   - **Allowed service origins**: solo el origen de CoverU, por ejemplo `https://cover-u-app.vercel.app` (sin ruta).
5. Haz clic en **Create** y selecciónalo en **Credentials**.

## Paso 3 — Conectar WhatsApp

1. Haz clic en el módulo **Watch Events** → **Create a webhook** y ponle un nombre (por ejemplo `CoverU WhatsApp inbound`).
2. En **Connection**, haz clic en **Add**, elige el tipo **WhatsApp Business Cloud** y el modo **Regular**.
3. Inicia sesión con la cuenta de Facebook que administra la cuenta de WhatsApp Business, elige el portafolio y la cuenta de WhatsApp Business, y termina el onboarding de Meta.
4. En **Events**, marca **Messages** (sin eso los mensajes entrantes no disparan el escenario).
5. Haz clic en el módulo **Send a Message** y selecciona la misma conexión de WhatsApp Business Cloud.

**Probar con el número de prueba de Meta (el mismo día, sin esperar aprobación):** el número que entrega Meta puede escribir a **5 destinatarios verificados**. En la consola de desarrolladores de Meta abre tu app → **WhatsApp** → **API Setup** y agrega cada teléfono de prueba en **To** → **Manage phone numbers** (el destinatario recibe un código por WhatsApp). En el módulo **Send a Message**, el **Receiver** debe ir solo con dígitos para números de prueba (`5939XXXXXXXX`, sin `+`, espacios ni guiones).

**Cambiar al número real después:** agrega el número de producción a la misma cuenta de WhatsApp Business, regístralo y vuelve a conectar el módulo Watch Events a la conexión con ese número. El número real acepta cualquier formato marcable con código de país, y CoverU indexa el hilo por `from`, así que los hilos de prueba quedan separados.

## Paso 4 — Configurar `BASE_URL`

1. Haz clic en el módulo **Set variable** (`BASE_URL`).
2. Reemplaza `https://REPLACE_WITH_COVERU_HOST` por el origen de CoverU **sin** barra final:
   - Prueba en Preview: la URL de Preview de Vercel de este PR, por ejemplo `https://cover-u-app-git-cursor-whatsapp-agent-e-43783a-kraken-lab-media.vercel.app`
   - Después: el dominio de producción, por ejemplo `https://coveru.ec`
3. El módulo HTTP ya arma `{{2.BASE_URL}}/api/whatsapp/agent`, con **POST**, cuerpo **JSON** `{from, message_id, text, timestamp}`, respuesta parseada y timeout de **90 s**.

## Paso 5 — Hacer una prueba

1. Haz clic en **Run once** (abajo a la izquierda). El módulo Watch Events queda en *Waiting for data*.
2. Desde uno de los teléfonos verificados, envía un texto al número de WhatsApp Business, por ejemplo
   `Hola, quiero cotizar un plan para hombre de 35 años en Costa`.
3. Revisa la ejecución:
   - El módulo **HTTP** debe devolver `200` y un `data.reply` de texto. Un `401` significa que el valor del keychain está mal o que `COVERU_API_KEY` no existe en ese entorno de Vercel.
   - **Send a Message** corre solo si `reply` no está vacío; deberías recibir la respuesta en WhatsApp.
4. Escribe `quiero hablar con un asesor`. CoverU activa la bandera de traspaso y devuelve una confirmación. En el siguiente mensaje la API responde `{ "reply": "" }`, el filtro detiene el escenario y el cliente no recibe respuestas automáticas — un asesor continúa la conversación a mano por WhatsApp.
5. Cuando la prueba pase, activa el escenario (**ON**).

## Problemas frecuentes

| Síntoma | Causa probable |
| --- | --- |
| El escenario no se dispara | No marcaste **Messages**, o falló la verificación del webhook en Meta. Revisa el webhook de Watch Events y los logs de entrega de Meta. |
| `401` en el módulo HTTP | Falta el prefijo `Bearer ` en el keychain, o `COVERU_API_KEY` no está configurada en ese entorno de Vercel. |
| `500 service_unavailable` | Faltan las variables de service role de Supabase en ese entorno de Vercel. |
| `409 message_in_flight` | Ese `message_id` sigue procesándose de una ejecución anterior. Espera; un reintento posterior devuelve la respuesta guardada. |
| Dos respuestas iguales | El escenario se relanzó desde el inicio porque falló Send a Message. Resuelve esa ejecución incompleta reintentando **solo el envío**; CoverU ya devuelve la respuesta guardada para el mismo `message_id`. |
