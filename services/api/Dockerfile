FROM eclipse-temurin:21-jdk AS builder

WORKDIR /build
COPY proto/ ./proto/
COPY services/api/ ./services/api/

WORKDIR /build/services/api
RUN sed -i 's/\r$//' mvnw \
    && chmod +x mvnw \
    && ./mvnw -B -DskipTests package

FROM eclipse-temurin:21-jre-alpine
RUN addgroup -S crucible && adduser -S -G crucible crucible
WORKDIR /app
COPY --from=builder /build/services/api/target/crucible-api.jar app.jar
USER crucible
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
