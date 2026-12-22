FROM eclipse-temurin:21-jdk AS builder

WORKDIR /build/services/api
COPY proto/ /build/proto/
COPY services/api/pom.xml ./
COPY services/api/.mvn/ ./.mvn/
COPY services/api/mvnw ./
RUN sed -i 's/\r$//' mvnw \
    && chmod +x mvnw \
    && ./mvnw -B generate-sources dependency:go-offline

COPY services/api/src/ ./src/
RUN ./mvnw -B -DskipTests package

FROM eclipse-temurin:21-jre-alpine
RUN addgroup -S crucible && adduser -S -G crucible crucible
WORKDIR /app
COPY --from=builder /build/services/api/target/crucible-api.jar app.jar
USER crucible
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "/app/app.jar"]
